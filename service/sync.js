// Synchronisation Firebase : écoute media_commands destinées à ce deviceId,
// exécute via player/queue, publie l'état dans media_state (y compris position
// de lecture pour la barre de progression), et tient à jour media_devices
// (présence/heartbeat) pour que TeMa Web App sache si ce poste est en ligne.
const fs = require('fs');
const { admin } = require('./firebase');
const { genererAnnonceVocale } = require('./tts');

function demarrerSync({ db, config, player, queue, storageBucket, relayClient }) {
  const deviceId = config.deviceId;
  const stateRef = db.collection('media_state').doc(deviceId);
  const deviceRef = db.collection('media_devices').doc(deviceId);

  let dernierTimestampTraite = 0;
  let etatService = 'demarrage';
  let volumeActuel = config.defaultVolume ?? 70;
  let annonceEnCours = false; // suspend la détection de fin de piste pendant une annonce
  let operationEnCours = false; // idem pendant un redémarrage VLC (changement d'EQ) — sans
                                 // ça, la boucle de surveillance confond le redémarrage avec
                                 // une fin de piste naturelle et saute à la piste suivante.
  let sourceTypeActuel = 'playlist'; // 'playlist' | 'internet_radio' — une radio n'a pas de
                                      // "fin de piste", l'avancement automatique doit l'ignorer.
  let sourceActuelleId = null; // mémorise le sourceId courant pour relancer la radio après STOP

  async function publierState(maj) {
    await stateRef.set({
      ...maj,
      derniereSynchro: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  }

  async function annoncerDevice(statut) {
    await deviceRef.set({
      label: config.deviceLabel || deviceId,
      statut,
      derniereSynchro: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  }

  // Lance la lecture d'une piste donnée et publie l'état correspondant.
  // Centralise ce qui était dupliqué entre PLAY / NEXT / PREVIOUS / SET_PLAYLIST.
  async function jouerPiste(piste) {
    if (!piste) { await publierState({ erreur: 'Aucune piste en file — chargez une playlist', status: 'stopped' }); return; }
    sourceTypeActuel = 'playlist';
    const cheminLocal = await queue.telechargerSiBesoin(piste);
    await player.jouer(cheminLocal);
    await publierState({
      status: 'playing', nowPlaying: piste.titre, artiste: piste.artiste || '', album: piste.album || '',
      duree: piste.duree || 0, erreur: null
    });
    // VLC met parfois 1-2 secondes à connaître la durée réelle du fichier après
    // in_play — on retente quelques fois immédiatement plutôt que d'attendre la
    // prochaine vérification périodique (1s), pour que la barre de progression
    // affiche la bonne durée dès le début de la lecture.
    for (let essai = 0; essai < 5; essai++) {
      await new Promise(r => setTimeout(r, 400));
      try {
        const e = await player.etat();
        if (e?.length) { await publierState({ duree: e.length }); break; }
      } catch { /* on retentera au prochain essai ou via surveillerLecture */ }
    }
  }

  // ── Feature 5 : Annonces commerciales — coupe la musique (fade + pause), joue
  // l'annonce jusqu'à sa fin réelle (poll VLC), puis reprend la musique exactement
  // où elle en était. La détection de fin de piste normale est suspendue le temps
  // de l'annonce pour ne pas interférer avec l'avancement automatique de la queue. ──
  async function jouerAnnonce(trackId) {
    if (annonceEnCours) { console.warn('[SYNC] Annonce déjà en cours — ignorée'); return; }
    const trackDoc = await db.collection('media_tracks').doc(trackId).get();
    if (!trackDoc.exists) { await publierState({ erreur: `Annonce introuvable : ${trackId}` }); return; }
    const annonce = { id: trackId, ...trackDoc.data() };

    annonceEnCours = true;
    let etatAvant = null, positionAvant = 0;
    try {
      etatAvant = await player.etat();
      positionAvant = etatAvant?.time || 0;
    } catch { /* tant pis, on reprendra du début */ }

    try {
      if (etatAvant?.state === 'playing') await player.fade(volumeActuel, Math.round(volumeActuel * 0.15), 1500);
      await publierState({ status: 'announcement', nowPlaying: `📢 ${annonce.titre}` });
      const cheminLocal = await queue.telechargerSiBesoin(annonce);
      await player.jouer(cheminLocal);
      await player.definirVolume(volumeActuel);

      // Attend la fin réelle de l'annonce (poll), avec garde-fou anti-blocage.
      const debut = Date.now();
      const dureeMaxMs = 5 * 60 * 1000;
      let terminee = false;
      while (!terminee && (Date.now() - debut) < dureeMaxMs) {
        await new Promise(r => setTimeout(r, 1000));
        const e = await player.etat();
        if (e && e.state === 'stopped') terminee = true;
      }

      const pisteCourante = queue.pisteCourante();
      if (pisteCourante) {
        await jouerPiste(pisteCourante);
        if (positionAvant) await player.seek(positionAvant);
        await player.definirVolume(volumeActuel);
      } else {
        await publierState({ status: 'stopped', nowPlaying: '' });
      }
    } finally {
      annonceEnCours = false;
    }
  }

  // ── Feature 7 : Sources Audio — pattern "Source Provider". Une seule entrée,
  // chargerSource(), résout n'importe quel type de source (playlist aujourd'hui,
  // radio internet, demain Spotify/Deezer/Apple Music/podcasts) sans jamais changer
  // la commande envoyée par le navigateur (SET_SOURCE) ni le reste du moteur. ──
  async function chargerSource(sourceId) {
    // Prévient le relais "Retour de Son" qu'une nouvelle source démarre, pour qu'il
    // vide tout ce qui restait en attente côté navigateur — sinon l'ancien son
    // (ex: la playlist précédente) continuerait à se jouer un moment après le
    // changement, donnant l'impression que la diffusion n'a pas vraiment changé.
    if (relayClient) relayClient.signalerChangementSource();
    if (sourceId.startsWith('playlist:')) {
      const playlistId = sourceId.slice('playlist:'.length);
      sourceTypeActuel = 'playlist';
      const pistes = await queue.chargerPlaylist(playlistId);
      await publierState({ playlistId, sourceId, sourceType: 'playlist', erreur: null });
      if (pistes.length) await jouerPiste(pistes[0]);
      return;
    }
    const sourceDoc = await db.collection('media_sources').doc(sourceId).get();
    if (!sourceDoc.exists) { await publierState({ erreur: `Source introuvable : ${sourceId}` }); return; }
    const source = sourceDoc.data();
    if (source.sourceType === 'internet_radio') {
      sourceTypeActuel = 'internet_radio';
      sourceActuelleId = sourceId;
      // Une radio est un flux en direct : VLC le lit directement depuis l'URL,
      // sans téléchargement (contrairement à une piste de playlist).
      await player.jouer(source.config.url);
      await player.definirVolume(volumeActuel);
      await publierState({
        status: 'playing', nowPlaying: source.nom, artiste: '', album: '', duree: 0, position: 0,
        playlistId: null, sourceId, sourceType: 'internet_radio', erreur: null
      });
    } else {
      await publierState({ erreur: `Type de source non géré : ${source.sourceType} (connecteur à ajouter)` });
    }
  }

  async function traiterCommande(doc) {
    const data = doc.data();
    if (data.deviceId && data.deviceId !== deviceId) return;
    if (!data.timestamp || data.timestamp <= dernierTimestampTraite) return;
    dernierTimestampTraite = data.timestamp;

    console.log(`[SYNC] Commande reçue : ${data.command}`, data.params || {});
    etatService = 'synchronisation';
    try {
      switch (data.command) {
        case 'PLAY': {
          if (sourceTypeActuel === 'internet_radio' && sourceActuelleId) {
            await chargerSource(sourceActuelleId);
          } else {
            const piste = queue.pisteCourante();
            await jouerPiste(piste);
          }
          break;
        }
        case 'PAUSE':
          await player.pause();
          await publierState({ status: 'paused' });
          // Synchronise immédiatement dernierEtatVlc : sans ça, le prochain sondage de
          // surveillerLecture() voit "playing" → "paused"/"stopped" et croit (à tort)
          // que la piste vient de se terminer naturellement, et enchaîne sur la suivante.
          dernierEtatVlc = 'paused';
          break;
        case 'STOP':
          await player.stop();
          await publierState({ status: 'stopped' });
          dernierEtatVlc = 'stopped';
          break;
        case 'NEXT':
          await jouerPiste(queue.suivante());
          break;
        case 'PREVIOUS':
          await jouerPiste(queue.precedente());
          break;
        case 'SET_PLAYLIST': { // conservé pour compatibilité — l'UI utilise désormais SET_SOURCE
          if (relayClient) relayClient.signalerChangementSource();
          const pistes = await queue.chargerPlaylist(data.params.playlistId);
          sourceTypeActuel = 'playlist';
          await publierState({ playlistId: data.params.playlistId, erreur: null });
          if (pistes.length) await jouerPiste(pistes[0]);
          break;
        }
        case 'SET_SOURCE':
          await chargerSource(data.params.sourceId);
          break;
        case 'SET_VOLUME':
          volumeActuel = data.params.volume;
          await player.definirVolume(data.params.volume);
          await publierState({ volume: data.params.volume, erreur: null });
          break;
        case 'SET_SHUFFLE':
          queue.definirShuffle(data.params.shuffle);
          await publierState({ shuffle: data.params.shuffle, erreur: null });
          break;
        case 'SET_REPEAT':
          queue.definirRepeat(data.params.repeat);
          await publierState({ repeat: data.params.repeat, erreur: null });
          break;
        case 'SET_ORDER':
          queue.definirOrdre(data.params.ordre);
          await publierState({ ordre: data.params.ordre, erreur: null });
          break;
        case 'SEEK':
          await player.seek(data.params.secondes);
          await publierState({ erreur: null });
          break;
        case 'PLAY_ANNOUNCEMENT':
          jouerAnnonce(data.params.trackId); // pas d'await : ne bloque pas le traitement des commandes suivantes
          break;
        case 'GENERATE_TTS_ANNOUNCEMENT':
          // Pas d'await : la génération (appel ElevenLabs + upload) prend plusieurs
          // secondes, on ne doit pas bloquer le traitement des commandes suivantes.
          (async () => {
            try {
              await publierState({ ttsStatut: 'en_cours' });
              await genererAnnonceVocale({ db, storageBucket, config }, data.params);
              await publierState({ ttsStatut: 'succes' });
            } catch (err) {
              console.error('[TTS] Erreur génération annonce :', err.message);
              await publierState({ ttsStatut: 'erreur', ttsErreur: err.message });
            }
          })();
          break;
        case 'SET_EQ': {
          // Changer l'EQ nécessite de relancer VLC (voir player.js) — on capture donc
          // la piste et la position avant coupure, pour reprendre exactement pareil.
          // operationEnCours suspend la détection de fin de piste pendant tout le
          // redémarrage, sinon la boucle de surveillance saute à la piste suivante.
          operationEnCours = true;
          try {
            let etatAvantEQ = null;
            try { etatAvantEQ = await player.etat(); } catch { /* tant pis */ }
            const positionAvantEQ = etatAvantEQ?.time || 0;
            await publierState({ etatService: 'synchronisation', erreur: null });
            await player.redemarrerAvecEQ(data.params.bands, data.params.preamp);
            const pisteCouranteEQ = queue.pisteCourante();
            if (pisteCouranteEQ) {
              await jouerPiste(pisteCouranteEQ);
              if (positionAvantEQ) await player.seek(positionAvantEQ);
              await player.definirVolume(volumeActuel);
            }
            await publierState({ eqBands: data.params.bands, eqPreamp: data.params.preamp, erreur: null });
          } finally {
            dernierEtatVlc = 'playing'; // évite une fausse détection de fin de piste au prochain poll
            operationEnCours = false;
          }
          break;
        }
        case 'SET_BALANCE':
          await player.definirBalance(data.params.valeur);
          await publierState({ balance: data.params.valeur, erreur: null });
          break;
        case 'SET_NORMALIZE':
          await player.definirNormalize(data.params.actif);
          await publierState({ normalize: data.params.actif, erreur: null });
          break;
        case 'SET_LIMITER':
          await player.definirLimiter(data.params.actif);
          await publierState({ limiter: data.params.actif, erreur: null });
          break;
        case 'FADE_OUT':
          await player.fade(volumeActuel, 0, data.params.dureeMs || 3000);
          break;
        case 'FADE_IN':
          await player.fade(0, volumeActuel, data.params.dureeMs || 3000);
          break;
        default:
          console.warn(`[SYNC] Commande inconnue ignorée : ${data.command}`);
      }
      await doc.ref.update({ statut: 'traitee' });
      etatService = 'connecte';
    } catch (err) {
      console.error('[SYNC] Erreur traitement commande :', err.message);
      await doc.ref.update({ statut: 'erreur', erreurDetail: err.message });
      await publierState({ erreur: err.message });
      etatService = 'erreur';
    }
  }

  db.collection('media_commands')
    .where('deviceId', '==', deviceId)
    .where('statut', '==', 'en_attente')
    .onSnapshot(snap => {
      snap.docChanges().forEach(change => {
        if (change.type === 'added') traiterCommande(change.doc);
      });
    }, err => console.error('[SYNC] Écoute media_commands interrompue :', err.message));

  // ── Boucle de surveillance VLC (Feature 3 + Feature 6) : publie la position de
  // lecture pour la barre de progression, et déclenche l'avancement automatique
  // en fin de piste (lecture continue), en respectant shuffle/repeat/ordre.
  //
  // Optimisation quota Firestore : intervalle à 15 s (au lieu de 5 s) et le
  // heartbeat (media_devices) est fusionné ici toutes les 4 itérations (60 s).
  // Résultat : ~7 200 écritures/jour au lieu de ~51 840 — sous la limite Spark. ──
  let dernierEtatVlc = 'stopped';
  let _cycleCompteur = 0;
  async function surveillerLecture() {
    _cycleCompteur++;
    if (annonceEnCours || operationEnCours) return;
    try {
      const etat = await player.etat();
      if (etat) {
        etatService = 'connecte';
        const maj = { etatService, position: etat.time || 0 };
        if (etat.length) maj.duree = etat.length;
        await publierState(maj);
        const finDePisteAtteinte = sourceTypeActuel === 'playlist' && dernierEtatVlc === 'playing' && etat.state === 'stopped';
        dernierEtatVlc = etat.state;
        if (finDePisteAtteinte) {
          const suivante = queue.suivante();
          if (suivante) await jouerPiste(suivante);
          else await publierState({ status: 'stopped', nowPlaying: '' });
        }
      } else {
        etatService = 'connecte';
      }
    } catch (err) {
      etatService = 'erreur';
    }
    // Heartbeat media_devices fusionné : 1 write toutes les 4 itérations (≈60 s)
    if (_cycleCompteur % 4 === 0) {
      annoncerDevice('online').catch(() => {});
    }
  }
  const _surveillanceMs = config.surveillerLectureIntervalMs || 15000;
  setInterval(surveillerLecture, _surveillanceMs);

  // ── Feature 5 : déclenchement automatique des annonces planifiées (toutes les
  // X minutes, dans un créneau horaire donné). Vérifié toutes les 60s. ──
  const dernierDeclenchementParAnnonce = {};
  async function verifierAnnoncesPlanifiees() {
    if (annonceEnCours || operationEnCours) return;
    try {
      const snap = await db.collection('media_tracks').where('mediaType', '==', 'announcement').get();
      const maintenant = new Date();
      const heureActuelle = maintenant.getHours() * 60 + maintenant.getMinutes();
      for (const doc of snap.docs) {
        const a = doc.data();
        if (!a.actif || !a.planning?.frequenceMin) continue;
        if (a.planning.heureDebut && a.planning.heureFin) {
          const [hd, md] = a.planning.heureDebut.split(':').map(Number);
          const [hf, mf] = a.planning.heureFin.split(':').map(Number);
          const debut = hd * 60 + md, fin = hf * 60 + mf;
          if (heureActuelle < debut || heureActuelle > fin) continue;
        }
        const dernier = dernierDeclenchementParAnnonce[doc.id] || 0;
        if (Date.now() - dernier >= a.planning.frequenceMin * 60 * 1000) {
          dernierDeclenchementParAnnonce[doc.id] = Date.now();
          console.log(`[SYNC] Annonce planifiée déclenchée : ${a.titre}`);
          jouerAnnonce(doc.id);
        }
      }
    } catch (err) { console.error('[SYNC] Vérification annonces planifiées :', err.message); }
  }
  setInterval(verifierAnnoncesPlanifiees, 60000);

  etatService = 'connecte';
  annoncerDevice('online');
  publierState({ etatService });

  process.on('SIGINT', async () => { etatService = 'arrete'; await publierState({ etatService }); await annoncerDevice('offline'); process.exit(0); });
  process.on('SIGTERM', async () => { etatService = 'arrete'; await publierState({ etatService }); await annoncerDevice('offline'); process.exit(0); });
}

module.exports = { demarrerSync };
