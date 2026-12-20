#!/usr/bin/env node
/*
 * Migration du plan comptable TeMa (renumérotation des comptes dans les données existantes).
 *
 * Rien n'est modifié sans commande explicite. Par défaut tout se fait sur un FICHIER de sauvegarde (copie des données).
 *
 *   node migrer-plan.js sauvegarde --cle cle.json --sortie sauvegarde.json     (Firestore -> fichier, lecture seule)
 *   node migrer-plan.js inventaire --entree sauvegarde.json                      (comptes réellement utilisés)
 *   node migrer-plan.js simuler    --entree sauvegarde.json                      (ce qui changerait, rien n'est écrit)
 *   node migrer-plan.js appliquer  --entree sauvegarde.json --sortie migre.json  (écrit une COPIE migrée + journal.json)
 *   node migrer-plan.js appliquer-firestore --cle cle.json --entree sauvegarde.json --confirmer "JE CONFIRME LA MIGRATION"
 *   node migrer-plan.js restaurer-firestore --cle cle.json --journal journal.json --confirmer "JE CONFIRME LA RESTAURATION"
 *
 * Options : --mapping mapping.csv  --banques bancaires.json  --tolerer-non-valide (essais sur copie uniquement)
 */
'use strict';
const fs = require('fs');
const path = require('path');

const PHRASE_MIGRATION = 'JE CONFIRME LA MIGRATION';
const PHRASE_RESTAURATION = 'JE CONFIRME LA RESTAURATION';
const VERSION_PLAN = 'plan-2026-v1';   // marqueur posé sur chaque document migré : empêche un second passage
const QUOTA_ECRITURES_JOUR = 20000; // plan Spark de Firebase
const COLLECTIONS = ['ecritures_comptables', 'depenses', 'depenses_recurrentes', 'rh_paie', 'rh_avances', 'rh_prets', 'bank_deposits'];

// ── Arguments ───────────────────────────────────────────────
function lireArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      a[k] = v;
    } else a._.push(argv[i]);
  }
  return a;
}
function echec(msg) { console.error('\n✖ ' + msg + '\n'); process.exit(1); }

// ── Correspondance ──────────────────────────────────────────
function chargerMapping(fichier) {
  const lignes = fs.readFileSync(fichier, 'utf8').split(/\r?\n/).filter(l => l.trim() && !l.startsWith('#'));
  const entete = lignes.shift().split(';');
  const rows = lignes.map((l, i) => {
    const c = l.split(';'); const r = {};
    entete.forEach((h, j) => { r[h.trim()] = (c[j] || '').trim(); });
    r._ligne = i + 1;
    return r;
  });
  const map = { lignes: {}, ancien: {} };
  const vus = new Set();
  rows.forEach(r => {
    if (!map[r.format]) echec(`mapping.csv ligne ${r._ligne} : format inconnu « ${r.format} »`);
    const cle = r.format + '|' + r.ancien;
    if (vus.has(cle)) echec(`mapping.csv : l'ancien compte ${r.ancien} (${r.format}) apparaît deux fois`);
    vus.add(cle);
    map[r.format][r.ancien] = r;
  });
  // Deux anciens comptes peuvent viser le même nouveau compte (regroupement), mais un nouveau compte ne doit pas
  // être cible d'un compte ET rester utilisé tel quel sans être lui-même listé : on le signale seulement.
  return { rows, map };
}

function appliquable(r) { return r && r.nouveau && r.statut !== 'ne-pas-migrer' && r.statut !== 'a-decider'; }

// ── Transformation d'un document ────────────────────────────
function nouvelIntitule(r) { return `${r.nouveau} — ${r.intitule_nouveau}`; }

function remapCompte(valeur, format, map, ctx) {
  if (valeur == null || valeur === '') return valeur;
  const v = String(valeur);
  ctx.vus[format][v] = (ctx.vus[format][v] || 0) + 1;
  const r = map[format][v];
  if (!r) return valeur;
  if (r.statut === 'a-decider' || !r.nouveau) { ctx.aDecider.add(format + ':' + v); return valeur; }
  if (r.statut === 'ne-pas-migrer') return valeur;
  if (r.statut !== 'valide') ctx.nonValides.add(format + ':' + v);
  return r.nouveau;
}

function remapLignes(lignes, map, ctx) {
  return lignes.map(l => {
    const r = map.lignes[String(l.compte)];
    const nouveau = remapCompte(l.compte, 'lignes', map, ctx);
    const copie = { ...l, compte: nouveau };
    if (r && appliquable(r)) copie.intitule = nouvelIntitule(r);
    if (ctx.colCourante === 'ecritures_comptables') {
      const t = ctx.totaux.lignes[String(l.compte)] = ctx.totaux.lignes[String(l.compte)] || { debit: 0, credit: 0, n: 0 };
      t.debit += Number(l.debit) || 0; t.credit += Number(l.credit) || 0; t.n++;
    }
    return copie;
  });
}

function transformer(col, doc, map, banques, ctx) {
  if (doc._planMigre === VERSION_PLAN) { ctx.dejaMigres++; return null; }
  ctx.colCourante = col;
  const avant = {}, apres = {};
  const poser = (champ, nouvelle) => {
    if (JSON.stringify(doc[champ]) !== JSON.stringify(nouvelle)) { avant[champ] = doc[champ] === undefined ? null : doc[champ]; apres[champ] = nouvelle; }
  };
  const banque = champ => { if (doc[champ] && banques[doc[champ]]) poser(champ, banques[doc[champ]]); };

  if (col === 'ecritures_comptables') {
    if (Array.isArray(doc.lignes) && doc.lignes.length) poser('lignes', remapLignes(doc.lignes, map, ctx));
    else if (doc.compteDebit || doc.compteCredit) {
      poser('compteDebit', remapCompte(doc.compteDebit, 'ancien', map, ctx));
      poser('compteCredit', remapCompte(doc.compteCredit, 'ancien', map, ctx));
    }
  } else if (col === 'rh_paie') {
    if (Array.isArray(doc.ecritureLignes)) poser('ecritureLignes', remapLignes(doc.ecritureLignes, map, ctx));
    banque('banquePaiement');
  } else if (col === 'depenses') {
    if (doc.compteCharge) poser('compteCharge', remapCompte(doc.compteCharge, 'lignes', map, ctx));
    if (doc.compteTresorerie) poser('compteTresorerie', remapCompte(doc.compteTresorerie, 'lignes', map, ctx));
    banque('banque');
  } else if (col === 'rh_avances' || col === 'rh_prets') {
    if (doc.compteTresorerie) poser('compteTresorerie', remapCompte(doc.compteTresorerie, 'lignes', map, ctx));
    banque('banquePaiement');
  } else if (col === 'depenses_recurrentes' || col === 'bank_deposits') {
    banque('banque');
  }
  if (!Object.keys(apres).length) return null;
  avant._planMigre = null; apres._planMigre = VERSION_PLAN;
  return { avant, apres };
}

function parcourir(donnees, map, banques) {
  const ctx = { vus: { lignes: {}, ancien: {} }, totaux: { lignes: {} }, aDecider: new Set(), nonValides: new Set(), changements: [], dejaMigres: 0 };
  const desequilibres = [];
  COLLECTIONS.forEach(col => {
    Object.entries(donnees[col] || {}).forEach(([id, doc]) => {
      const t = transformer(col, doc, map, banques, ctx);
      if (t) {
        ctx.changements.push({ collection: col, id, avant: t.avant, apres: t.apres });
        // Contrôle : une écriture migrée doit rester équilibrée (le total ne change pas, mais on vérifie)
        const l = t.apres.lignes;
        if (l) {
          const d = l.reduce((s, x) => s + (Number(x.debit) || 0), 0), c = l.reduce((s, x) => s + (Number(x.credit) || 0), 0);
          if (d !== c) desequilibres.push(`${col}/${id}`);
        }
      }
    });
  });
  ctx.desequilibres = desequilibres;
  return ctx;
}

// ── Rapports ────────────────────────────────────────────────
const f = n => new Intl.NumberFormat('fr-FR').format(Math.round(n));

function afficherInventaire(donnees, map) {
  const ctx = parcourir(donnees, map, {});
  console.log('\nCOMPTES UTILISÉS DANS LES ÉCRITURES (format « lignes »)');
  console.log('compte   | lignes | total débit | total crédit | décision');
  Object.keys(ctx.totaux.lignes).sort().forEach(c => {
    const r = map.lignes[c]; const t = ctx.totaux.lignes[c];
    const dec = !r ? 'conservé' : r.statut === 'a-decider' ? 'À DÉCIDER' : r.nouveau === c ? `libellé : ${r.intitule_nouveau}` : `→ ${r.nouveau}`;
    console.log(`${c.padEnd(8)} | ${String(t.n).padStart(6)} | ${f(t.debit).padStart(11)} | ${f(t.credit).padStart(12)} | ${dec}`);
  });
  const anc = Object.keys(ctx.vus.ancien);
  if (anc.length) {
    console.log('\nCOMPTES DES TRÈS ANCIENNES ÉCRITURES (compteDebit / compteCredit)');
    anc.sort().forEach(c => { const r = map.ancien[c]; console.log(`${c.padEnd(8)} | ${String(ctx.vus.ancien[c]).padStart(6)} | ${!r ? 'conservé' : r.statut === 'a-decider' ? 'À DÉCIDER' : '→ ' + r.nouveau}`); });
  }
}

function afficherSimulation(donnees, map, banques) {
  const ctx = parcourir(donnees, map, banques);
  const parCol = {};
  ctx.changements.forEach(c => { parCol[c.collection] = (parCol[c.collection] || 0) + 1; });
  console.log('\nDOCUMENTS QUI SERAIENT MODIFIÉS');
  Object.entries(parCol).forEach(([c, n]) => console.log(`  ${c.padEnd(24)} ${n}`));
  if (ctx.dejaMigres) console.log(`  (${ctx.dejaMigres} document(s) déjà migrés ignorés)`);
  console.log(`  TOTAL                    ${ctx.changements.length} écriture(s) Firestore (quota gratuit : ${QUOTA_ECRITURES_JOUR}/jour)`);
  if (ctx.changements.length > QUOTA_ECRITURES_JOUR * 0.75) console.log('  ⚠ Plus de 75 % du quota quotidien : passer au plan Blaze ou répartir sur plusieurs jours.');
  if (ctx.aDecider.size) console.log('\n⚠ Comptes utilisés mais « à décider » : ' + [...ctx.aDecider].join(', '));
  if (ctx.nonValides.size) console.log('⚠ Comptes proposés mais pas encore validés par le comptable : ' + [...ctx.nonValides].join(', '));
  if (ctx.desequilibres.length) console.log('✖ Écritures déséquilibrées après migration : ' + ctx.desequilibres.join(', '));
  return ctx;
}

function controlerPourApplication(ctx, args) {
  const pb = [];
  if (ctx.aDecider.size) pb.push('des comptes utilisés sont encore « à décider » : ' + [...ctx.aDecider].join(', '));
  if (ctx.nonValides.size && !args['tolerer-non-valide']) pb.push('des correspondances ne sont pas au statut « valide » : ' + [...ctx.nonValides].join(', '));
  if (ctx.desequilibres.length) pb.push('des écritures seraient déséquilibrées : ' + ctx.desequilibres.join(', '));
  if (pb.length) echec('Migration refusée :\n  - ' + pb.join('\n  - '));
}

function ecrireJournal(ctx, fichier) {
  fs.writeFileSync(fichier, JSON.stringify({ date: new Date().toISOString(), changements: ctx.changements }, null, 2));
  console.log(`Journal des modifications : ${fichier}`);
}

// ── Firestore (firebase-admin chargé seulement ici) ─────────
let _db = null;
function ouvrirFirestore(cle) {
  if (_db) return _db;
  if (!cle) echec('Option --cle <fichier de clé de compte de service> obligatoire pour Firestore.');
  let admin;
  try { admin = require(path.resolve(__dirname, '../service/node_modules/firebase-admin')); }
  catch (e) { try { admin = require('firebase-admin'); } catch (e2) { echec('firebase-admin introuvable : lancer « npm install » dans le dossier service.'); } }
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(fs.readFileSync(cle, 'utf8'))) });
  _db = admin.firestore();
  return _db;
}

async function sauvegarderFirestore(args) {
  const db = ouvrirFirestore(args.cle);
  const sortie = args.sortie || `sauvegarde-${new Date().toISOString().slice(0, 10)}.json`;
  const out = {};
  for (const col of COLLECTIONS) {
    const snap = await db.collection(col).get();
    out[col] = {};
    snap.forEach(d => { out[col][d.id] = d.data(); });
    console.log(`  ${col}: ${snap.size} document(s)`);
  }
  fs.writeFileSync(sortie, JSON.stringify(out));
  console.log(`Sauvegarde écrite : ${sortie} (lecture seule, rien n'a été modifié)`);
}

async function ecrireFirestore(changements, inverse, args) {
  const db = ouvrirFirestore(args.cle);
  let ecrits = 0, conflits = [];
  for (let i = 0; i < changements.length; i += 200) {
    const lot = changements.slice(i, i + 200);
    const refs = lot.map(c => db.collection(c.collection).doc(c.id));
    const docs = await db.getAll(...refs);
    const batch = db.batch();
    lot.forEach((c, j) => {
      const attendu = inverse ? c.apres : c.avant, nouveau = inverse ? c.avant : c.apres;
      const actuel = docs[j].exists ? docs[j].data() : null;
      // On n'écrit que si le document n'a pas changé depuis la sauvegarde (sinon on le signale).
      const intact = actuel && Object.keys(attendu).every(k => JSON.stringify(actuel[k] === undefined ? null : actuel[k]) === JSON.stringify(attendu[k]));
      if (!intact) { conflits.push(`${c.collection}/${c.id}`); return; }
      batch.update(refs[j], nouveau); ecrits++;
    });
    await batch.commit();
    console.log(`  ${Math.min(i + 200, changements.length)}/${changements.length} traités`);
  }
  console.log(`\n${ecrits} document(s) ${inverse ? 'restaurés' : 'migrés'}.`);
  if (conflits.length) console.log(`⚠ ${conflits.length} document(s) ignorés car modifiés depuis la sauvegarde (à refaire avec une sauvegarde récente) :\n  ` + conflits.slice(0, 20).join('\n  '));
}

// ── Programme principal ─────────────────────────────────────
(async () => {
  const args = lireArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd) echec('Commande manquante. Voir l\'en-tête de migrer-plan.js.');
  const dossier = __dirname;
  const { map } = chargerMapping(args.mapping || path.join(dossier, 'mapping.csv'));
  const banques = JSON.parse(fs.readFileSync(args.banques || path.join(dossier, 'bancaires.json'), 'utf8')).renommages || {};
  const charger = () => {
    if (!args.entree) echec('Option --entree <sauvegarde.json> obligatoire.');
    return JSON.parse(fs.readFileSync(args.entree, 'utf8'));
  };

  if (cmd === 'sauvegarde') return sauvegarderFirestore(args);
  if (cmd === 'inventaire') return afficherInventaire(charger(), map);
  if (cmd === 'simuler') { afficherSimulation(charger(), map, banques); console.log('\n(Simulation : rien n\'a été écrit.)'); return; }

  if (cmd === 'appliquer') {
    const donnees = charger();
    const ctx = afficherSimulation(donnees, map, banques);
    controlerPourApplication(ctx, args);
    ctx.changements.forEach(c => { Object.assign(donnees[c.collection][c.id], c.apres); });
    const sortie = args.sortie || 'migre.json';
    fs.writeFileSync(sortie, JSON.stringify(donnees, null, 1));
    console.log(`\nCopie migrée écrite : ${sortie} (la sauvegarde d'origine n'est pas modifiée).`);
    return ecrireJournal(ctx, path.join(path.dirname(path.resolve(sortie)), 'journal.json'));
  }

  if (cmd === 'appliquer-firestore') {
    if (args.confirmer !== PHRASE_MIGRATION) echec(`Confirmation requise : --confirmer "${PHRASE_MIGRATION}"`);
    const donnees = charger();
    const age = (Date.now() - fs.statSync(args.entree).mtimeMs) / 3600000;
    if (age > 24) echec(`La sauvegarde a ${Math.round(age)} h : refaire « sauvegarde » juste avant de migrer.`);
    const ctx = afficherSimulation(donnees, map, banques);
    controlerPourApplication(ctx, args);   // refuse tout statut autre que « valide »
    if (args['tolerer-non-valide']) echec('--tolerer-non-valide est interdit sur Firestore.');
    ecrireJournal(ctx, `journal-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    // Verrou : la migration ne se joue qu'une fois (un second passage ré-échangerait 421/422 sur les documents créés depuis).
    const verrou = ouvrirFirestore(args.cle).collection('ohada_counters').doc('migration_' + VERSION_PLAN);
    if ((await verrou.get()).exists) echec(`La migration ${VERSION_PLAN} a déjà été appliquée (verrou ohada_counters/migration_${VERSION_PLAN}).`);
    await ecrireFirestore(ctx.changements, false, args);
    await verrou.set({ version: VERSION_PLAN, date: new Date().toISOString(), documents: ctx.changements.length });
    console.log('Verrou posé : la migration ne pourra pas être rejouée.');
    return;
  }

  if (cmd === 'restaurer-firestore') {
    if (args.confirmer !== PHRASE_RESTAURATION) echec(`Confirmation requise : --confirmer "${PHRASE_RESTAURATION}"`);
    if (!args.journal) echec('Option --journal <journal.json> obligatoire.');
    const j = JSON.parse(fs.readFileSync(args.journal, 'utf8'));
    return ecrireFirestore(j.changements, true, args);
  }
  echec(`Commande inconnue : ${cmd}`);
})().catch(e => { console.error('✖ Erreur :', e.message); process.exit(1); });
