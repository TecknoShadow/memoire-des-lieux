# Mémoire des lieux

Une application web de réalité augmentée qui reconnaît un lieu ou un objet précis
(tronc d'arbre, porte, balançoire, panneau…) à partir de photos et raconte l'histoire qu'on y a attachée.

## Utilisation

- **Souvenirs** : créez un souvenir avec 3 à 6 photos du lieu (une de près sur un détail unique,
  d'autres sous d'autres angles), son histoire, et un indice vers le lieu suivant.
  Touchez la photo principale pour choisir où l'histoire s'accroche.
- **Explorer** : prenez une photo ou lancez la caméra en direct. Si le lieu est reconnu,
  l'histoire s'affiche accrochée dessus, et le curseur « tel qu'il était » superpose l'ancienne photo.
- **Ajouter cette vue à sa mémoire** : la vue du jour devient une référence de plus, pour suivre
  un lieu qui change avec le temps.

La caméra en direct et le GPS demandent une adresse **https** (GitHub Pages, par exemple).
Les souvenirs sont gardés dans le navigateur de l'appareil (IndexedDB).

## Fichiers

- `engine.js` : moteur de reconnaissance sans dépendance (points FAST, descripteurs binaires
  orientés de type ORB, appariement par distance de Hamming, homographie par RANSAC).
- `app.js` : interface, stockage, caméra, superposition en perspective (CSS `matrix3d`).
- `index.html` : page et styles.

Pour l'essayer en local : `python3 -m http.server`, puis ouvrir http://localhost:8000
(la caméra fonctionne sur `localhost`).
