# Brouillons et réponses

## Choix de l’expéditeur (CART-93, migrations 0044 et 0045)

La réception, le droit de lire une boîte et le droit d’envoyer sont trois choses distinctes.

- Dans **Espace → Adresse d’envoi principale**, le propriétaire ou un administrateur choisit le défaut des nouveaux messages après une vérification de sécurité récente. Ce choix ne donne aucun droit et ne modifie pas les brouillons existants.
- Pour une réponse, Courrier privilégie la boîte de livraison (enveloppe SMTP, y compris en Cci) ou l’expéditeur du message sortant auquel on répond. Le fil reste dans le même domaine. Si cette boîte ne permet pas l’envoi, il faut choisir explicitement une autre identité autorisée du domaine. Courrier ne bascule pas sur le pilote.
- L’adresse du brouillon et celle de la confirmation proviennent de la même sélection. Changer d’identité ne déplace pas le brouillon vers une autre boîte. Au moment d’envoyer, Courrier vérifie les droits, l’adresse, la version du brouillon et le domaine. Un envoi dont l’acceptation reste incertaine ne doit pas être rejoué automatiquement.

### Confirmation et modifications concurrentes

La migration 0045 ajoute une révision aux deux types de brouillons. Un ancien brouillon ou une réponse restaurée utilise son identifiant jusqu’à la première modification. L’horodatage reste réservé à l’affichage. Chaque sauvegarde produit une révision unique et compare la révision de départ avec celle en base, y compris si deux onglets enregistrent dans la même milliseconde. Une première sauvegarde de réponse ne peut pas écraser une réponse existante. Réduire la réponse attend la sauvegarde, sans effacer le texte si elle échoue.

La confirmation d’un nouveau message inclut les identifiants des fichiers affichés. L’envoi vérifie la révision, l’identité et l’ensemble exact des pièces jointes dans la requête qui verrouille le brouillon. Une modification dans un autre onglet exige une nouvelle lecture et une nouvelle confirmation. Les clients ouverts avant la mise à jour doivent être rechargés.

### Simuler un envoi avec Cloudflare sur son poste

Lancer `npm run dev:mail-local` et ouvrir l’adresse locale affichée avec le compte de démonstration indiqué dans le terminal. Pour simuler les réponses du service Courrier : `COURRIER_LOCAL_FROM=hello@courrier.day npm run dev:mail-local`. Le domaine de l’adresse choisie détermine le nom de l’espace simulé. Ne pas saisir de données réelles : le simulateur peut journaliser le contenu des messages.

1. Ouvrir le fil **Test de réception · Simulation locale** et choisir **Répondre**. Le brouillon « Bien reçu. » existe avant que l’expéditeur soit sélectionné.
2. Cliquer sur **Utiliser …** dans le champ **De**, puis rouvrir le brouillon. L’adresse et le texte sont conservés.
3. Cliquer sur **Envoyer**. Dès que le serveur confirme la mise en attente, le compositeur se ferme. Le décompte reste visible pendant la navigation dans les vues de l’espace. **Annuler l’envoi** pendant les dix secondes rouvre le brouillon avec ses destinataires et pièces jointes. Le principe est le même pour un nouveau message, une réponse et un transfert.
   Si un autre message est en cours de rédaction, l’annulation le laisse à l’écran. **Reprendre le brouillon** sauvegarde d’abord le message en cours avant de rouvrir le précédent. Si la sauvegarde échoue, le compositeur ne se ferme pas. Une mise en attente refusée ne ferme pas non plus le compositeur.
4. Pour tester la fermeture de l’onglet, cliquer à nouveau sur **Envoyer**. Attendre l’apparition du décompte, puis fermer l’onglet en laissant le serveur de simulation tourner. L’envoi simulé part au plus tôt à l’expiration du délai. Fermer ou recharger la page ne constitue pas une annulation et ne réaffiche pas le bouton.
5. Pour un nouveau message, utiliser `contact@example.test` : la boîte principale de l’espace est déjà sélectionnée. L’autre espace ne dispose d’aucun expéditeur.

Par défaut, le script génère sa propre configuration Wrangler dans un répertoire temporaire, avec D1, R2 et une file locale. Pour les e-mails, seul le binding `CORRESPONDENCE` est présent : il utilise [la simulation locale de Cloudflare](https://developers.cloudflare.com/email-service/observability/local-development/sending/) avec `--local`, `remote: false`, un expéditeur et un destinataire fictif autorisé. Aucun envoi réseau, changement DNS ou accès aux boîtes réelles n’est nécessaire. Ctrl+C efface les données de la simulation.

Le simulateur seul configure `MAIL_OUTBOX` et crée la table temporaire de `scripts/lib/local-outbox.sql`. Le serveur réserve la révision du brouillon et confie uniquement un identifiant à la file. Seul l’auteur dans son espace peut annuler avant l’échéance. Le consommateur vérifie à nouveau les droits et n’expédie qu’une fois, même si la file rejoue l’événement. Une acceptation incertaine exige une vérification manuelle. Sans ce binding, l’interface garde la confirmation existante et le serveur refuse une demande différée plutôt que d’envoyer immédiatement. Ce prototype ne modifie ni les invitations ni la configuration de production.

`npm run test:mail-local` lance une instance jetable et contrôle le délai, l’annulation, la restauration des brouillons, les deux envois dans l’explorateur local de Wrangler, les références du fil, la pièce jointe, les droits et l’absence de doublon. Ces tests ne démontrent ni la livraison en production ni l’autorisation d’un usage particulier.

### Configuration et limites

Appliquer les deux migrations avant le Worker, sans modification de brouillon en cours. La migration 0044 conserve l’identité du pilote uniquement si la boîte exacte de l’espace historique est active et son domaine vérifié. Les anciennes réponses et les réponses restaurées sans identité nécessitent une sélection explicite. Les paramètres d’envoi ne sont pas inclus dans les archives de courrier.

Le binding `EMAIL` reste limité au pilote historique. Les invitations et les réinitialisations utilisent un [binding séparé](#notifications-de-compte). Ne pas élargir sa liste d’expéditeurs pour ouvrir un nouvel espace. La [FAQ de Cloudflare](https://developers.cloudflare.com/email-service/reference/faq/) indique que ce service est exclusivement transactionnel. Le sélecteur ne transforme pas ce service en fournisseur de correspondance humaine.

Pour activer une nouvelle adresse, l’opérateur doit :

1. Choisir un fournisseur autorisant la correspondance humaine et vérifier le domaine auprès de ce fournisseur. Contrôler le SPF du domaine d’enveloppe, la signature DKIM et l’alignement DMARC avec le From visible. Ne pas dupliquer les TXT SPF ni remplacer des enregistrements existants sans vérification. La preuve TXT de propriété dans Courrier ne suffit pas.
2. Relier un service distinct `CORRESPONDENCE` avec une méthode RPC `send(message)` acceptant la forme `EmailMessageBuilder` et renvoyant `{ messageId: '<id@domaine>' }` après acceptation. Il doit préserver les destinataires, pièces jointes, In-Reply-To et References, appliquer sa propre liste d’expéditeurs et tenir les Cci hors des en-têtes visibles. Aucun fournisseur supplémentaire n’est livré ni activé par ces migrations.
3. Déclarer uniquement la boîte validée dans `mailbox_senders` avec son identifiant, l’espace, l’adresse exacte et le transport `correspondence`. Il n’existe pas de route utilisateur pour autoriser un domaine entier. Vérifier les accès individuels avant de choisir l’adresse principale.
4. Tester sur une boîte contrôlée avec autorisation préalable. Contrôler le From réel, les résultats SPF/DKIM/DMARC, le classement de la copie et le fil de réponse. Si le transport ou le droit manque, l’identité doit être absente du sélecteur.

Les tests utilisent un transport simulé et une base isolée. `npm run test:email` vérifie le stockage et les envois simulés ; `npm run test:auth` couvre les droits via HTTP et le parcours de rédaction dans Chromium. Ils ne prouvent pas la délivrabilité externe.

### Test de livraison entre deux boîtes contrôlées

Le binding temporaire `CORRESPONDENCE_TEST` ne sert qu’à vérifier le trajet entre
`hello@courrier.day` et `jeremie@corpinot.cc`. Cloudflare limite séparément les
[expéditeurs et les destinataires](https://developers.cloudflare.com/email-service/configuration/send-bindings/).
Le serveur exige en plus que chaque destinataire (À, Cc et Cci) soit l’autre boîte.
Il vérifie le brouillon avant sa réservation et juste avant la remise au fournisseur.
Un refus local laisse le brouillon modifiable. Si la remise est incertaine, ne pas réessayer automatiquement.

**Désactivé par défaut.** Sans le secret Worker `COURRIER_DELIVERY_TEST_OWNER_ID`,
le binding de test est inerte, même si les deux identités existent déjà dans D1.
Le déploiement ne crée aucune autorisation. La preview n’a pas ce binding.
`remote: false` concerne uniquement le développement local.

1. **Préparer après accord.** Vérifier que le secret est absent, puis contrôler la version,
   les deux listes Cloudflare, les accès et les éventuelles redirections de réception.
   Si les deux identités sont absentes, appliquer [le script opérateur](../scripts/lib/provision-correspondence-test.sql)
   à la base prévue, hors migrations. Il ajoute les deux lignes ou aucune. En cas d’état
   partiel ou inattendu, s’arrêter et vérifier les identités sans élargir les accès.
2. **Activer séparément.** Après validation, définir ce secret sur le seul Worker visé
   avec l’UUID du compte Courrier autorisé, jamais son adresse e-mail. Ne pas le versionner.
   Le serveur vérifie à chaque sélection et avant remise que ce compte est administrateur
   de plateforme, propriétaire des deux espaces et seul titulaire d’un accès actif aux deux
   boîtes. Une identité manquante, un accès supplémentaire ou un secret invalide bloque
   l’essai, sans repli sur le pilote.
3. **Vérifier après rechargement.** Tant que le secret est présent, l’éditeur ne propose
   que la boîte de test de l’espace courant à ce compte, et aucune aux autres utilisateurs.
   Le réglage de l’adresse principale est verrouillé. Écrire et Transférer proposent
   l’adresse temporaire sans changer le défaut enregistré. Un ancien brouillon ne change
   jamais d’expéditeur automatiquement. Les invitations, réinitialisations et transferts
   automatiques à réception n’utilisent pas ce circuit.
4. **Tester après validation du message et de la destination.** Envoyer un message sans
   données sensibles, puis vérifier sa réception, son authentification et le fil de réponse.
5. **Arrêter.** Supprimer le secret (ne pas le laisser vide), puis vérifier le retour
   des choix et du défaut précédents. Les lignes D1 ne suffisent pas à réactiver le test.
   Avant de retirer ces lignes, contrôler leurs identifiants, leur provenance et leur usage.

### Destinataires externes pour les deux adresses du propriétaire

**Le déploiement seul ne change pas le test.** Le binding séparé `CORRESPONDENCE_EXTERNAL`
limite les expéditeurs aux deux mêmes adresses, mais ne fixe aucune liste de destinataires.
Il n’est pas disponible en preview. L’application vérifie que le compte désigné par
`COURRIER_DELIVERY_TEST_OWNER_ID` reste propriétaire des deux espaces et garde l’accès exclusif
aux deux boîtes. Seule l’adresse de l’espace courant est proposée. Ce mode n’ouvre pas l’envoi
aux autres membres ni aux autres boîtes.
Il ne modifie ni les notifications de compte ni les transferts automatiques.

**Essayer sans rien transmettre :**

- `npm run dev:mail-local -- --external` crée deux copies locales des boîtes et un compte fictif.
  Dans l’espace Courrier, répondre à `contact@example.test`. Dans « Espace Courrier existant »,
  écrire à `client@example.test`. N’utiliser que du contenu et des contacts fictifs.
- `npm run test:mail-local -- --external` vérifie ces deux envois dans l’explorateur local
  de Wrangler, y compris les copies, le fil et le refus d’un mauvais expéditeur.
  Cette variante reproduit l’envoi immédiat avec confirmation, sans `MAIL_OUTBOX`.
  Sans `--external`, le test reste celui de l’annulation de dix secondes.

**Activation ultérieure, après validation séparée :** vérifier les deux expéditeurs, les droits
et la compatibilité des usages avec les [conditions de Cloudflare](https://developers.cloudflare.com/email-service/reference/faq/).
Conserver le secret propriétaire actuel. Définir uniquement sur le Worker visé le secret
`COURRIER_EXTERNAL_RECIPIENTS` à la valeur exacte `enabled`. Une valeur différente, même vide,
ou l’absence de l’identité ou du transport requis bloque l’envoi. Sans ce nouveau secret,
la restriction entre les deux adresses reste en vigueur. Pour la rétablir, supprimer uniquement
`COURRIER_EXTERNAL_RECIPIENTS` et vérifier la présence du binding de test et du secret propriétaire.
Ne pas retirer les deux secrets : cela remettrait en service le pilote historique.

Les limites sur le format et le nombre de destinataires restent en vigueur. Courrier compare
les champs À, Cc et Cci avant et après le verrouillage du brouillon. Une modification inattendue
annule la confirmation et impose de recharger le brouillon. Seule la table temporaire du
simulateur de file contient la nouvelle empreinte des destinataires. Aucune migration de production.

## Notifications de compte

Les invitations et les liens de réinitialisation partent de **Courrier** (`hello@courrier.day`) via `ACCOUNT_EMAIL`, en français comme en anglais. Le Worker ne choisit jamais l’adresse pilote ni celle d’un membre en remplacement. Ce binding ne crée pas de boîte de réception et n’ajoute pas d’expéditeur au sélecteur. En preview, les deux bindings restent limités à la même adresse de test. La canarie reste sans envoi.

**Avant de déployer**, y compris en preview :

1. Activer [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/) pour `courrier.day`. Attendre la validation du domaine et des enregistrements d’authentification. Une fois la production mise à jour, les deux parcours dépendent de ce domaine.
2. Prévoir une destination surveillée pour les réponses à `hello@courrier.day`. Vérifier séparément la réception, les MX et la règle de routage exacte si Cloudflare Email Routing est utilisé.
3. Vérifier la configuration générée avec `npm run test:auth`. Les tests locaux ne prouvent pas la délivrabilité. Après autorisation, tester les deux notifications sur un compte contrôlé dans la preview restreinte avant la fusion. Contrôler le champ De, SPF, DKIM, DMARC, les liens à usage unique et l’arrivée des réponses.
4. Après le déploiement, vérifier les deux parcours sur un compte de contrôle autorisé avant les invitations réelles. En cas d’échec, suspendre les invitations et revenir à la version précédente du Worker si nécessaire. Cette modification ne nécessite aucune migration D1.

## État du pilote — 1 octobre 2026

Cloudflare Email Sending indique `verbatims.cc` **Enabled** et **Configured** dans le compte Courrier. Le quota quotidien affiché est de 1 000 envois. Courrier utilise l’alias `courrier-test@verbatims.cc` comme expéditeur pour son premier parcours de réponse.

Le formulaire de réponse enregistre un brouillon dans D1. Chaque envoi passe par une confirmation dans l’interface et ajoute la réponse envoyée au fil, à D1 et à R2. Les en-têtes `In-Reply-To` et `References` relient la réponse au fil entrant. L’archive R2 d’un envoi est nommée `sent-copy.eml` : elle reconstitue le contenu texte transmis et l’identifiant fourni par Cloudflare, car Email Sending ne renvoie pas le MIME exact après traitement par le fournisseur.

## Rédaction autonome — déployée le 13 octobre 2026

Le compositeur `Écrire` et la liste des brouillons sont déployés par Workers Builds depuis `main` (commit `943f121`, version Worker `fad3bbda`, 100 % du trafic, état Ready). `Écrire` ouvre un nouveau brouillon au lieu de reprendre le dernier ; le compteur de brouillons ouvre `/mail/drafts`, qui permet de les ouvrir ou de les supprimer. Le compositeur permet de saisir plusieurs destinataires séparés par des virgules, points-virgules ou espaces, de formater le message avec Tiptap, d’ajouter des images intégrées et des pièces jointes conservées dans R2, puis de confirmer l’envoi. L’expéditeur reste `courrier-test@verbatims.cc`.

Les fichiers sont limités à 32. Courrier estime la taille du message MIME complet, y compris le corps, l’encodage base64 des pièces jointes et les en-têtes, et garde une marge de 64 Kio sous la limite Cloudflare de 5 Mio. Le compositeur affiche cette estimation et bloque l’ajout ou l’envoi qui dépasserait le budget. Les images intégrées sont limitées à JPEG, PNG, GIF et WebP. En local, Wrangler simule l’envoi : la vérification de l’interface ne prouve pas la livraison. Les routes `/mail/inbox` et `/mail/drafts` ont été vérifiées visuellement en production. Le 14 octobre, deux envois de contrôle enrichis depuis le compositeur autonome ont été marqués **Delivered** dans le journal Cloudflare : un vers Gmail et un vers HEY. Les deux incluaient titres HTML, liste à puces et pièce jointe texte ; le rendu et la pièce jointe ont été vérifiés dans chaque boîte. Les copies sont aussi présentes dans Courrier. Gmail confirme SPF PASS (IP `104.30.16.86`), DKIM PASS pour `verbatims.cc` et DMARC PASS. L’original HEY confirme SPF PASS (IP `104.30.16.86`), DKIM PASS pour `verbatims.cc` et `cloudflare-smtp.net`, et DMARC PASS pour `verbatims.cc`. Wrangler, avec `wrangler.jsonc`, ne signale aucune migration distante à appliquer ; cela confirme que toutes les migrations locales déclarées, dont `0013` et `0014`, sont déjà appliquées.

## Piste différée — pièces jointes volumineuses via R2

Cette piste est à explorer lors d’un cycle ultérieur ; elle ne fait pas partie du compositeur actuel. Pour les fichiers trop volumineux pour être joints directement au message, Courrier pourrait les stocker dans un bucket R2 privé et insérer un lien de téléchargement dans l’email. Les petites pièces jointes continueraient à être envoyées normalement.

Pour une image volumineuse insérée dans le corps, étudier la génération d’une miniature légère affichée dans le message, avec un lien vers l’image originale. Si l’email dépasse le budget actuel, l’image originale serait partagée par lien plutôt qu’intégrée en MIME.

Avant l’implémentation, décider :

- combien de temps conserver les fichiers dans R2 et comment leur suppression automatique sera configurée ;
- comment protéger les téléchargements et quelle durée donner aux liens ;
- comment révoquer un lien avant son expiration (par exemple, via un endpoint Courrier contrôlé par un jeton révocable plutôt qu’une URL pré-signée seule) ;
- quelles tailles et quels formats accepter, et si les miniatures sont générées à l’envoi ou à la demande.

Les URL pré-signées R2 sont une option à évaluer, pas encore un choix arrêté : elles donnent accès à quiconque possède l’URL jusqu’à son expiration. Voir la documentation Cloudflare sur les [URL pré-signées R2](https://developers.cloudflare.com/r2/api/s3/presigned-urls/) et les [règles de cycle de vie des objets](https://developers.cloudflare.com/r2/buckets/object-lifecycles/).

## Garde-fous du prototype

- Le binding `EMAIL` limite l’expéditeur à `courrier-test@verbatims.cc`. Courrier ne maintient pas d’allowlist applicative des destinataires ; chaque envoi exige une session Courrier, la permission d’envoi et un accès actif à la boîte expéditrice, puis une confirmation dans l’interface. Depuis le 17 octobre, l’Access du Worker ne s’applique qu’aux previews ; la production est publiquement joignable et dépend de ces contrôles applicatifs.
- En local, le binding est simulé par Wrangler : aucun email réel n’est envoyé. Le contenu est journalisé par le simulateur ; Courrier conserve aussi une copie d’envoi dans les données locales. En production, le Worker utilise le service Cloudflare Email Sending.
- Les réponses sont envoyées à l’expéditeur du message auquel on répond, sous réserve que le domaine d’envoi soit autorisé par Cloudflare et que la session Courrier dispose des autorisations nécessaires. Toute ancienne variable `COURRIER_ALLOWED_RECIPIENTS` configurée dans `.dev.vars` ou Workers Builds est désormais ignorée et peut être supprimée séparément.
- Cette suppression est une décision technique de Courrier, pas une autorisation d’usage accordée par Cloudflare : leur documentation actuelle indique que Email Service est destiné aux emails transactionnels et ne prend pas encore en charge les emails marketing. Vérifier la compatibilité auprès de Cloudflare avant d’utiliser ce service pour des campagnes marketing ou comme service d’envoi général. Voir la [FAQ Cloudflare Email Service](https://developers.cloudflare.com/email-service/reference/faq/).
- Le script `postbuild` ne modifie que le point d’entrée Worker généré. `npm run deploy` applique les migrations distantes puis déploie, sans exiger de liste de destinataires.
- Les réponses à des messages reçus restent prises en charge. Le compositeur autonome et la liste de brouillons sont déployés ; un premier envoi réel du compositeur vers Gmail a validé la livraison, le HTML et une pièce jointe texte. Les pièces jointes entrantes restent consultables dans Courrier. L’expéditeur reste limité à `courrier-test@verbatims.cc`.
- Si Cloudflare renvoie une erreur dont l’acceptation est incertaine, ou si Courrier ne peut pas terminer l’archivage après acceptation, le brouillon reste verrouillé en `sending`. Vérifier la boîte destinataire avant toute nouvelle tentative afin d’éviter un doublon.
- Une réponse envoyée depuis la vue d’un message du Screener ou de la corbeille est refusée.

## Vérification de production

Le 2 octobre 2026, une réponse en texte seul a été envoyée depuis Courrier vers une boîte Gmail contrôlée. Elle est arrivée dans Gmail et apparaît dans Courrier comme le second message du fil. Gmail l’a rattachée à la conversation existante `Test Courrier 2` ; ce regroupement est cohérent avec les en-têtes de réponse, il ne s’agissait pas d’un nouveau fil autonome.

Les détails du message dans Gmail indiquent `courrier-test@verbatims.cc` comme expéditeur, `verbatims.cc` comme domaine signataire, `cf-bounce.verbatims.cc` comme relais et un chiffrement TLS. Dans **Afficher l’original**, Gmail rapporte **SPF PASS** (IP `104.30.16.86`), **DKIM PASS** pour `verbatims.cc` et **DMARC PASS**. Ces résultats confirment l’authentification de ce message de test précis ; ils ne suffisent pas à établir la réputation du domaine ni la délivrabilité vers d’autres fournisseurs.

Un second message de test, adressé à `jerem.t@codingbox.fr`, est arrivé dans HEY. Le message entrant utilisé pour ouvrir le fil a été classé dans l’Inbox pour ce message seulement ; aucune règle durable n’a été créée pour l’expéditeur. Dans **View original**, HEY rapporte `spf=pass` pour `bounces@cf-bounce.verbatims.cc` depuis `104.30.16.86`, `dkim=pass` pour `verbatims.cc` et `cloudflare-smtp.net`, et `dmarc=pass` pour `verbatims.cc`.

Le 14 octobre 2026, un message autonome de contrôle a été envoyé à la boîte Gmail de l’utilisateur, sans autre destinataire. Gmail l’a reçu dans la boîte de réception (pas dans Spam). Le message contient un `h1`, un `h2`, un paragraphe, une liste à puces et un petit fichier texte ; Gmail expose ces titres et éléments de liste comme HTML et affiche la pièce jointe après son contrôle antivirus. Courrier a également créé le fil `[TEST COURRIER] Mise en forme et pièce jointe` dans Inbox avec le contenu. Les détails Gmail montrent `courrier-test@verbatims.cc`, le relais `cf-bounce.verbatims.cc`, la signature `verbatims.cc` et TLS. **Afficher l’original** confirme SPF PASS (IP `104.30.16.86`), DKIM PASS pour `verbatims.cc` et DMARC PASS pour ce message.

Un second envoi autonome enrichi, adressé à `jc@codingbox.fr`, a été marqué **Delivered** dans Cloudflare et apparaît dans HEY. La vue du message montre le `h1`, le paragraphe, le `h2`, les trois éléments de la liste à puces et la pièce jointe `courrier-hey-attachment-test.txt`. Le fil est également présent dans Courrier. L’original HEY confirme SPF PASS (IP `104.30.16.86`), DKIM PASS pour `verbatims.cc` et `cloudflare-smtp.net`, et DMARC PASS pour `verbatims.cc`.

Le 14 octobre, un message de contrôle HTML avec le fichier texte `courrier-outlook-test.txt` a été envoyé à l’adresse du compte Outlook connecté (`jeremiecorpinot@outlook.com`), sans autre destinataire. Outlook l’a trouvé dans la boîte de réception ; le panneau de lecture expose le titre, les paragraphes, le sous-titre, la liste à puces et la pièce jointe (436 octets). La recherche Courrier retrouve aussi une copie dans Inbox avec le corps attendu. La source Outlook rapporte SPF PASS depuis `104.30.16.86`, DKIM PASS pour `verbatims.cc` et `cloudflare-smtp.net`, DMARC PASS pour `verbatims.cc`, ainsi que `compauth=pass`.

Le même jour, une réponse de contrôle depuis HEY vers `courrier-test@verbatims.cc` est apparue dans Inbox sous l’objet `Re: [TEST COURRIER] HTML et pièce jointe — HEY`. Courrier l’a groupée avec le message envoyé d’origine ; le compteur du fil indique 2 messages et l’extrait affiche le texte de réponse.

Lors d’une vérification du 14 octobre, avant le contrôle Outlook décrit ci-dessus, le journal Cloudflare Email Sending de `verbatims.cc`, réglé sur les dernières 24 heures, affichait **3 événements et 3 résultats Delivered** : les contrôles vers Gmail et HEY ainsi que l’envoi autonome précédent vers HEY. Le tableau de bord affichait alors un quota journalier de **3 / 1 000**. Aucun bounce ou rejet n’apparaissait parmi ces événements ; l’aperçu des taux de bounce et de plainte n’a pas été exploité pendant cette vérification. Cet échantillon réduit ne démontre pas une réputation stable. Aucun bounce réel n’a été provoqué ; continuer à observer les envois contrôlés et ne pas tester avec des adresses inventées.

L’envoi reste soumis à la confirmation explicite de l’utilisateur dans Courrier et à l’acceptation par Cloudflare. Continuer à observer les statistiques de livraison, bounces et plaintes à mesure que l’usage augmente. Cloudflare fournit ces statistiques dans l’onglet **Activity log** et sur la page d’aperçu du domaine. Cette observation concerne la délivrabilité et l’usage du service, pas une allowlist applicative.

Références Cloudflare : [Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/), [restrictions de binding](https://developers.cloudflare.com/email-service/configuration/send-bindings/), [en-têtes pris en charge](https://developers.cloudflare.com/email-service/reference/headers/).
