# Convention CSS

Nuxt charge `app/assets/css/main.css` globalement. Garder chaque style dans la
portée la plus étroite qui correspond à son usage :

- **Fondations globales** : `foundation.css`, `themes.css` ou un autre fichier
  global clairement nommé pour les resets, la typographie, les tokens, les
  valeurs de thème et le comportement du document.
- **Styles partagés** : les conserver dans une feuille globale de fonctionnalité
  quand plusieurs composants ou vues sans lien utilisent les mêmes sélecteurs,
  quand une règle cible du balisage tiers ou téléporté, ou quand elle dépend d'un
  parent situé hors du composant. Garder les tokens communs et les traitements
  des tags utilisés dans plusieurs vues près de leurs consommateurs partagés.
- **Styles de composants** : les placer dans le `<style scoped>` du composant
  quand ils ciblent uniquement son propre balisage. Pour un bloc long, utiliser
  une feuille adjacente importée par le composant et la scoper si possible.
  N'utiliser un sélecteur profond explicite que pour atteindre le balisage d'un
  composant enfant.
- **Styles de vue** : les conserver dans une feuille globale tant qu'ils
  décrivent la composition de la page. Les déplacer dans un composant seulement
  si celui-ci possède le balisage et le comportement responsive concernés.

## Cascade et migrations

`main.css` importe les feuilles globales dans un ordre défini. Elles restent
actuellement hors des couches après la déclaration d'ordre
`@layer vendor, app, overrides` : l'ordre source et la spécificité comptent donc
toujours pour départager les règles et interagir avec les styles tiers. Préserver
cet ordre pendant les migrations incrémentales et ne pas réordonner les feuilles
sans lien. Les variables de thème viennent de `themes.css` ; les composants
doivent continuer à les utiliser plutôt que de dupliquer leurs valeurs.

La première migration place dans `WorkspaceTagColorPicker.vue` le fieldset, la
légende, les pastilles, les états sélectionné/focus, l'espacement sur petit
écran et le variant d'édition du sélecteur de couleur des tags. Le parent fournit
explicitement le variant d'édition pour conserver son décalage vertical de 1 px.
Les variables de palette
(`.tag-color-*`) restent globales, car les cartes de mails et les contrôles de
tags des fils les utilisent aussi. Le reste de `workspace-tags.css` reste global
pour la composition de la page, l'éditeur intégré, les tags et les menus/popovers,
dont les sélecteurs traversent des frontières de composants.
`thread-reader-motion.css` reste également global pour le balisage généré du
lecteur et les préférences de mouvement réduit.

Pour chaque migration, vérifier les consommateurs des sélecteurs et les liens de
parenté ou de téléportation avant de scoper. Garder les états de thème et
d'interaction, les media queries et les règles de mouvement réduit dans la portée
qui possède le balisage. Comparer la vue avant/après sur des largeurs desktop et
mobile, puis consigner les états impossibles à exercer.
