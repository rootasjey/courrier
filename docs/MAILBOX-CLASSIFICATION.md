# Classement des messages

**Statut :** le Screener, le classement par expéditeur, le reclassement de l’historique, le déplacement ponctuel, l’annulation d’un changement de règle et le blocage d’une adresse exacte sont déployés en production. Le 2 octobre 2026, des essais réels ont confirmé que de nouveaux expéditeurs passent du Screener à Feed ou Paper et que leurs messages suivants vont directement dans la boîte choisie. Les listes Feed et Paper ont conservé ces messages après rechargement. La fiche expéditeur est implémentée, relue et vérifiée en production ; Workers Builds a publié le commit `7e029d3` dans la version `85ee5e5c` le 4 octobre. Le reclassement rétroactif d’un expéditeur et son annulation ont aussi été exercés sur six messages de test. Les règles par domaine ou motif et les exceptions automatiques restent hors périmètre.

## Objectif

Les trois boîtes doivent aider à décider où l’attention est nécessaire, sans classification opaque :

- **Imbox** : messages importants ou immédiats.
- **The Feed** : newsletters et lectures que l’on souhaite parcourir sans obligation de réponse.
- **Paper Trail** : reçus, confirmations et messages transactionnels à retrouver au besoin.
- **Screener** : étape distincte pour les expéditeurs encore inconnus, avant leur classement dans une boîte.

Ces destinations décrivent le classement de Courrier. Le filtre anti-spam reste indépendant.

## Comportements retenus ou proposés

| Situation | Comportement |
| --- | --- |
| Premier message d’un nouvel expéditeur | Le placer dans le Screener, où l’utilisateur choisit une destination. Ne pas deviner newsletter/reçu à partir du seul contenu. |
| Réponse vérifiée à un mail envoyé depuis Courrier | En l’absence de règle explicite, reprendre le dossier de l’envoi auquel la personne répond. Ne pas créer de règle pour son adresse. Un nouveau sujet indépendant reste dans le Screener. |
| Choix d’une destination pour un expéditeur | Enregistrer une règle par adresse d’expéditeur et domaine de boîte Courrier. Les futurs messages suivent cette règle. |
| Modification de la règle d’un expéditeur | **Confirmé :** reclasser également tous ses messages déjà reçus dans la nouvelle boîte. |
| Déplacement ponctuel d’un message | Distinguer « déplacer ce message » de « classer cet expéditeur », qui modifie la règle et re-classe tout son historique. |
| Conversation manuellement fusionnée | Depuis la conversation, seul le déplacement du groupe est proposé ; il ne modifie pas les règles des expéditeurs. Le déplacement isolé d’un message est refusé. Le reclassement d’un expéditeur se gère séparément : un groupe homogène suit la règle et conserve sa fusion, y compris après annulation ; un groupe contenant plusieurs expéditeurs ne peut pas être dispersé par cette action. Le cycle fusion/séparation a été vérifié localement et en production le 2 octobre 2026. |
| Nouveau message d’un expéditeur connu | Appliquer sa règle explicite. Le routage direct vers Feed et Paper a été confirmé en production sur un second message de chaque expéditeur test. |
| Réponse à une conversation mise dans Set Aside | Une réponse vérifiée du même correspondant reste dans Set Aside, même si cet expéditeur a une règle Feed/Paper. Si la vérification ou la recherche du message d’origine échoue, appliquer la règle de l’expéditeur ou, à défaut, envoyer le message dans le Screener, sans le marquer Set Aside. |
| Reclassement d’un expéditeur pendant que son fil est dans Set Aside | Set Aside reste prioritaire : les messages du fil et ses métadonnées de fusion restent dans Inbox. La règle change bien pour les messages indépendants et à venir. |
| Remettre un fil dans sa boîte après Set Aside | Si tous les expéditeurs entrants du fil ont la même destination effective, déplacer le fil entier vers cette boîte. Une règle absente correspond à la boîte d’origine du fil. En cas de destinations contradictoires, ou si aucune règle ne s’applique, restaurer le fil dans sa boîte d’origine ; ne jamais le disperser. Aujourd’hui, Set Aside ne peut être activé que depuis Inbox, qui est donc cette boîte d’origine. |
| Reply Later | File sans échéance, appliquée à toute la conversation ; le dossier d’origine est conservé et le fil est masqué de sa boîte principale. `L` ajoute ou retire la conversation de la file. Seule une réponse vérifiée du même correspondant hérite de cet état. Envoyer une réponse efface Reply Later pour tout le fil et renvoie vers son dossier d’origine. La règle d’un expéditeur ne reclasse pas un fil en attente ; il faut d’abord le retirer de Reply Later. Un fil ne peut pas être simultanément Reply Later et Set Aside. |
| Expéditeur bloqué | Bloquer l’adresse exacte et rejeter ses nouveaux messages dans le Worker avant stockage ou relais ; conserver les messages déjà reçus. Le blocage est distinct du classement en boîte. |
| Clear all dans le Screener | Écarter les messages en attente sans bloquer leurs expéditeurs ni changer leurs règles. Ils restent consultables dans l’historique du Screener. |
| Blocage par domaine ou motif | Non pris en charge ; à considérer séparément du blocage d’une adresse exacte et du filtre anti-spam. |

La reclassification rétroactive est confirmée. Un déplacement ponctuel ne modifie pas la règle existante ; les prochains messages suivent donc toujours cette règle. Pour un expéditeur encore au Screener, déplacer un seul message ne valide pas les suivants : ils restent au Screener. L’interface affiche cette différence avant l’action. Une fusion manuelle est un classement atomique : pour agir sur une partie seulement, il faut d’abord séparer les fils. Sur `localhost:3004`, un fil synthétique de 2 messages et un autre de 3 ont été fusionnés, déplacés ensemble d’Inbox vers Feed puis remis dans Inbox, puis séparés. Les deux fils ont retrouvé leurs compteurs d’origine ; aucun identifiant de fusion ne subsiste. Les endpoints de déplacement isolé d’un message et de reclassement d’un expéditeur dans un groupe mixte ont répondu HTTP 409, sans mutation. Un second parcours avec deux fils du même expéditeur a confirmé que son reclassement conserve le groupe et que l’annulation restaure le dossier de la fusion ; la séparation a rendu les deux fils d’origine. Dossiers, règles et regroupements des données synthétiques de ce parcours ont été restaurés. Les migrations `0009` et `0010` sont appliquées en production. Après le déploiement de `712d5b7` (Workers version 33), deux fils synthétiques `[Courrier test fusion]` ont été réunis en une conversation de deux messages, puis séparés ; les deux fils d’origine sont revenus dans Inbox. Aucun autre message ni règle d’expéditeur n’a été modifié.

### Classement des réponses vérifiées

L’exception concerne les nouvelles livraisons reçues par le Worker, pas les imports ni les messages déjà classés.
Le serveur exige une seule adresse `From` et un résultat `dmarc=pass` dans le premier champ
[`Authentication-Results` ajouté par Cloudflare](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/)
avec un `header.from` explicite qui correspond au domaine du `From` dans ce même résultat DMARC.
DMARC authentifie un domaine, pas une personne. Courrier vérifie donc aussi la boîte de livraison et le correspondant
du message directement cité (`In-Reply-To`, ou le dernier identifiant de `References` si ce champ manque).
L’objet et les ancêtres plus anciens ne servent pas de preuve.

- Si Courrier a envoyé le message cité, la réponse doit revenir à la boîte expéditrice et provenir d’un destinataire effectif.
- Si Courrier l’a reçu, seul le même expéditeur dans la même boîte peut poursuivre un fil Set Aside ou Reply Later. Cela ne suffit pas pour un fil ordinaire.

Après contrôle du blocage, Courrier privilégie l’état Set Aside ou Reply Later d’un parent vérifié, puis la règle
de l’expéditeur, puis le dossier d’un envoi vérifié. Sinon le message rejoint le Screener. Si la référence est ambiguë,
si la lecture du parent échoue ou si ce dernier a été mis à la corbeille, seule la règle explicite peut éviter le Screener.

« Afficher le fil complet » réunit les messages classés dans différents dossiers, sans inclure les messages
du Screener ni s’en servir pour relier deux fils. Écarter un message dans l’historique du Screener ne le classe pas.
Après un déplacement vers Inbox, Feed ou Paper, le message peut rejoindre la conversation sans qu’une règle
soit créée pour les futurs messages de l’expéditeur.

### Fiche expéditeur — vérification locale

La fiche est accessible en cliquant sur l’adresse de l’expéditeur dans la vue d’un message. Elle affiche ses messages reçus, regroupés par domaine Courrier, avec leur boîte et leur date. Le choix d’une nouvelle destination applique la règle d’expéditeur et reclasse l’historique selon les comportements décrits ci-dessus ; Set Aside et Reply Later restent des files prioritaires. L’action peut être annulée pendant 20 secondes. Les groupes fusionnés restent atomiques et un groupe contenant plusieurs expéditeurs est refusé par l’API.

Sur `localhost:3004`, la route `/mail/senders/demo%40courrier.example` a été vérifiée dans Ego Browser à 1235 × 743. Le lien depuis le fil `[TEST] Demonstration thread` ouvre bien cette fiche ; les 9 messages de `demo@courrier.example` s’affichent avec leurs boîtes. Le reclassement a déplacé les trois messages ordinaires d’Inbox vers Feed ; les six messages Set Aside sont restés dans leur file. Après navigation vers Inbox puis retour par l’historique du navigateur, le bouton « Annuler » était toujours disponible. Son usage a rétabli la règle Inbox et les trois messages, sans modifier les six messages Set Aside.

Le 4 octobre 2026, le dashboard Workers Builds a confirmé que le commit `7e029d3` était publié dans la version `85ee5e5c`. Dans Ego Browser, la route de la fiche d’un expéditeur de test a affiché six messages reçus sous `verbatims.cc`, avec la règle Inbox. Ouvrir l’un des fils `[Courrier test fusion]`, puis cliquer sur l’adresse de l’expéditeur, a bien ramené à cette fiche. Le reclassement de la règle vers Feed a classé les six messages ; le bouton « Annuler » a ensuite confirmé la restauration des dossiers et de la règle précédente. L’API a vérifié qu’ils sont tous revenus dans Inbox ; aucun n’était Set Aside ou Reply Later. La fiche affichait de nouveau Inbox comme destination. Les messages et la règle sont dans leur état initial.

### Fiche contact — édition et note partagée

La fiche d’un expéditeur ou destinataire accessible depuis un fil complète la gestion des règles sans les modifier. Elle permet de définir un nom d’affichage, une adresse principale et des adresses secondaires, puis de conserver une note partagée dans l’espace Courrier avec la date et le membre qui l’a modifiée. L’historique regroupe les conversations reçues et envoyées par fil. L’accès à la fiche exige qu’au moins un message de l’adresse soit visible dans une boîte autorisée ; la lecture exige `mail.read` et les modifications `mail.write`. Ces fiches et notes sont incluses dans l’export v3 et sa restauration. La migration `0025_workspace_contacts.sql` a été appliquée en D1 de production.

Sur l’instance locale, l’édition du nom et d’une adresse secondaire, l’enregistrement et l’affichage de la note avec son auteur, puis le retrait du contact de vérification ont été parcourus dans le navigateur. Les API et les permissions ont aussi été contrôlées ; aucun message ni règle de classement n’a été modifié pendant le parcours.

## Vérification Set Aside en production — 4 octobre 2026

Un fil de test de deux messages, classé dans Inbox et sans état Set Aside ou Reply Later, a été mis de côté depuis la vue de lecture. Une réponse envoyée depuis le compte de test a rejoint le même fil : l’API retournait trois messages ayant le même identifiant de fil, tous avec `isSetAside: true`, `folder: Imbox` et `isReplyLater: false`. Le nouveau message était toujours non lu. Après retrait de Set Aside pour le fil, l’API a confirmé que les trois messages étaient revenus dans Inbox ; un rechargement affichait le fil dans les nouveaux messages avec un message non lu. Aucune règle d’expéditeur n’a été modifiée.

## Vérification en production — 2 octobre 2026

Deux expéditeurs contrôlés et distincts ont été utilisés sur `courrier-test@verbatims.cc` :

- Le premier message du premier expéditeur est apparu dans le Screener, a été classé dans Feed, puis un second message du même expéditeur est arrivé directement dans Feed.
- Le premier message du second expéditeur est apparu dans le Screener, a été classé dans Paper, puis un second message du même expéditeur est arrivé directement dans Paper.
- Les messages des deux parcours étaient toujours visibles dans leur boîte respective après rechargement de l’application.

Ces essais confirment le chemin de classement et la persistance des règles d’expéditeur en production pour Feed et Paper. Ils ne valident pas les exceptions automatiques, ni les règles de blocage par domaine ou motif. Les adresses et contenus des messages de test ne sont pas conservés dans cette documentation.

Le Worker appelle `setReject()` pour un expéditeur bloqué avant le stockage ou le relais. Aucun avis de non-distribution n’a été vu dans la boîte Outlook de l’expéditeur lors du contrôle rapporté ; la présence ou l’absence d’un tel avis ne confirme donc pas à elle seule le rejet SMTP. Au prochain message naturellement reçu d’une adresse bloquée, vérifier l’événement Cloudflare et confirmer que le message n’a pas été conservé dans D1/R2 ni relayé. Aucun bounce artificiel ne sera provoqué et le relais de secours reste actif.

La recherche de production dans Paper a été vérifiée séparément le 2 octobre 2026 : une requête ciblant un message de test déjà classé dans cette boîte a renvoyé un message dans un fil, avec l’étiquette Paper. La recherche dans les trois boîtes principales est ainsi confirmée en production.

Un essai complémentaire a changé temporairement la règle d’un expéditeur de Paper vers Feed. Ses deux messages existants ont immédiatement suivi la nouvelle destination. En production, le bouton d’annulation n’est pas apparu après le retour à la liste ; la règle a donc été remise à Paper en appliquant une seconde fois le classement par expéditeur. Le message ouvert pendant l’essai a été marqué lu automatiquement ; son état non lu a été restauré, et les deux messages sont revenus dans Paper, non lus. Le reclassement rétroactif est confirmé en production.

Le défaut d’affichage de l’annulation a ensuite été reproduit sur les données locales : le retour à la liste faisait perdre l’état local du composant. Le message d’action et son identifiant d’annulation sont maintenant conservés dans l’état Nuxt partagé entre routes. Sur `localhost:3004/mail/paper`, le bandeau est resté visible après le retour à la liste ; « Annuler » a restauré les deux messages dans leurs dossiers précédents.

Après le déploiement du commit `ca0083e` (version Cloudflare `763500d8`), le même parcours a été rejoué en production : les deux messages sont passés de Paper à Feed, le bandeau **Annuler** est resté visible au retour à la liste et l’action a restauré leurs dossiers Paper. Le message ouvert a été marqué lu par l’interface pendant l’essai ; son état non lu a été rétabli. Les deux messages sont actuellement dans Paper et non lus. Le parcours de reclassement rétroactif et son annulation sont confirmés en production.

La migration conserve dans leur boîte actuelle les messages déjà stockés. Elle crée une règle Imbox pour leurs expéditeurs afin que les futurs messages gardent le comportement déjà observé. Les expéditeurs sans règle arrivent au Screener.

## Parcours envisagés

### Nouvel expéditeur

```text
Screener
┌ Expéditeur + adresse ── aperçu du dernier message ┐
│ [Placer dans Imbox ▾] [Placer dans The Feed]      │
│                    [Placer dans Paper Trail]       │
└───────────────────────────────────────────────────┘
```

Le choix crée la règle de l’expéditeur et classe ses messages existants. La portée est indiquée avant confirmation. Un bouton « Annuler » reste disponible pendant 20 secondes ; il restaure les dossiers exacts des messages et la règle précédente. Cette annulation est transactionnelle et ne doit pas écraser une règle modifiée entre-temps.

### Expéditeur déjà classé

Depuis un message, une fiche expéditeur ou un menu d’action, présenter séparément :

1. déplacer ce message uniquement ;
2. changer la destination de cet expéditeur et reclasser tous ses messages.

Ne pas placer ces commandes dans un menu ambigu intitulé seulement « Déplacer ».

### Navigation clavier

Les touches `1`, `2` et `3` ouvrent respectivement Imbox, The Feed et Paper Trail ; `0` ouvre le Screener. Sur clavier AZERTY, `Maj+&`, `Maj+é` et `Maj+"` ouvrent aussi les trois boîtes principales via les touches physiques `Digit1`, `Digit2` et `Digit3`. Les raccourcis ne sont pas affichés dans le menu et n’interfèrent pas avec les champs de saisie ni les dialogues.

## Direction d’interface

- Concevoir les boîtes, le Screener et la fiche expéditeur comme un seul parcours cohérent.
- Garder une liste chronologique et une lecture concentrée plein écran.
- Faire apparaître le classement et ses effets au moment de la décision ; garder la liste et la lecture sobres.
- Les choix de thème sont dans la page Réglages dédiée, hors de la liste et de la lecture.
- Traiter l’interface existante comme un prototype fonctionnel à simplifier, pas comme le design final.

## Piste technique — à confirmer après les parcours

- Une destination est persistée sur chaque message ; l’API ne renvoie plus `Imbox` en dur.
- Une règle d’expéditeur liée au domaine de boîte choisit une des trois destinations.
- À la réception, appliquer la règle existante ; sans règle, classer dans le Screener.
- Lors d’un changement de règle, mettre à jour l’historique dans le même batch D1 et retourner le nombre de messages touchés.
- Les opérations HTTP de classement exigent une session Courrier, une permission de rôle et un accès actif aux boîtes concernées.
- Ne pas introduire de classification IA automatique dans cette première version.

La structure D1 conserve un instantané des dossiers et de la règle précédente pour permettre ce retour arrière. Les enregistrements d’annulation expirent après 24 heures ; l’action n’est exposée à l’interface que pendant 20 secondes. Le traitement des règles de blocage reste à décider après validation des parcours et des cas limites.
