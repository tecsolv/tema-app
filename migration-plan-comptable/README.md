# Migration du plan comptable TeMa

**État : préparation uniquement.** Cible : plan TeMa à 4 chiffres v2 (SARL, TEE à 5 %, banque BDU-CI) du 23/12/2026. Rien ici n'est branché sur l'application et rien n'a été exécuté sur les vraies données.

## Pourquoi
Plusieurs numéros du plan de l'application ne correspondent pas au plan SYSCOHADA révisé. Exemples : 421 et 422 sont inversés (421 = avances et acomptes, 422 = rémunérations dues), l'électricité est au 632 (le 632 officiel est « Rémunérations d'intermédiaires »), l'eau au 631 (officiel : frais bancaires), etc. S'y ajoutent des doublons (571 / 57100, 701 / 70100…). Le remplacement de la banque NSIA par BDU Banque est inclus.

## Fichiers
| Fichier | Rôle |
|---|---|
| `mapping.csv` | Ancien compte → nouveau compte. **À faire valider par le comptable** (colonne `statut` : `a-valider` → `valide`). |
| `bancaires.json` | Renommage des noms de banque (NSIA → BDU Banque). |
| `migrer-plan.js` | L'outil (Node 18+, aucune dépendance hors Firestore). |
| `exemple-sauvegarde.json` | Petit jeu de données fictif pour essayer l'outil. |

## Garde-fous
- Tout se fait d'abord sur une **copie** (fichier JSON). Firestore n'est touché que par `appliquer-firestore`.
- La migration réelle est **refusée** tant qu'une ligne du mapping utilisée par les données n'est pas `valide`, ou est `a-decider`.
- Phrase de confirmation obligatoire, sauvegarde de moins de 24 h obligatoire, journal de toutes les modifications (`journal-….json`).
- Chaque document migré reçoit `_planMigre` et un **verrou** est posé (`ohada_counters/migration_plan-2026-v1`) : impossible de rejouer, sinon 421 et 422 seraient ré-échangés.
- Un document modifié depuis la sauvegarde n'est pas écrasé : il est signalé.
- `restaurer-firestore` remet les anciennes valeurs à partir du journal.
- Les écritures restent équilibrées : seuls les numéros et intitulés changent, jamais les montants.

## Procédure
1. **Inventaire** (sur une sauvegarde) : `node migrer-plan.js inventaire --entree sauvegarde.json` → liste des comptes réellement utilisés.
2. Le comptable valide `mapping.csv` : passer chaque ligne en `valide`, trancher les `a-decider` (Wave 5313 / 524, Mobile Money 51200, BICICI 5216, impôts 641 / 448, stock 311, amortissements 68, TVA 443 à 445, 102, 471, 447 ancien).
3. **Essai** : `simuler` puis `appliquer` (écrit `migre.json`) sur une copie ; le comptable contrôle la balance avant/après.
4. Préparer le **lot applicatif** (voir ci-dessous) dans `index.html`.
5. **Fenêtre de maintenance** (boutique fermée, personne ne saisit) : `sauvegarde` → `appliquer-firestore` → déployer le nouveau `index.html` **aussitôt après**. L'ordre compte : entre la migration et le déploiement, l'ancienne application écrirait encore avec les anciens numéros.
6. Contrôler la balance. En cas de problème : `restaurer-firestore` et redéployer l'ancienne version.

## Lot applicatif (à faire au moment de la migration, pas avant)
Dans `index.html`, reprendre chaque numéro selon `mapping.csv` : `PLAN_COMPTABLE_OHADA` (plan v2 complet), `CATEGORIES_DEPENSE`, `BANQUES_DEPENSE`, `COMPTE_BANQUE_MAP`, `MODES_PAIEMENT_DEPENSE`, `COMPTE_TRESORERIE_PAR_*`, `COMPTE_PRODUIT_PAR_ZONE_OHADA`, comptes de trésorerie des versements, `lignesEcriturePaie`, `creerOctroiRH` / `annulerOctroiRH`, retours d'articles, achats, modèles d'écritures et plan « ancien » (`PLAN_COMPTABLE`).

À développer en plus (ce ne sont pas de simples renumérotations) :
- ventes par rayon (70111 à 70116) à partir de la catégorie de l'article ;
- écritures Mobile Money : dépôt = débit 5722 / crédit 552x, retrait = l'inverse, commission du relevé = débit 552x / crédit 7072 ;
- ventes en espèces sur le tiroir-caisse 5721, puis versement au coffre 5711 ;
- comptes marqués « Masqué » dans le plan v2.

## Limites connues
- La partie Firestore (`sauvegarde`, `appliquer-firestore`, `restaurer-firestore`) n'a **pas pu être testée** : elle demande la clé de compte de service. Tester d'abord sur un projet Firebase de test ou l'émulateur.
- Les numéros ont été vérifiés sur des sites privés reproduisant le SYSCOHADA révisé, pas sur le texte officiel : le comptable doit les confirmer.
- Le plan Spark de Firebase est limité à 20 000 écritures par jour ; l'outil affiche le nombre d'écritures nécessaires.
- Les champs de numéro de compte stockés ailleurs que dans `ecritures_comptables`, `depenses`, `depenses_recurrentes`, `rh_paie`, `rh_avances`, `rh_prets`, `bank_deposits` ne sont pas traités (à vérifier dans `config` / `parametres` lors de l'inventaire).
