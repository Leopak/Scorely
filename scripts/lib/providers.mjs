// Fornitori di immagini satellitari.
// Ogni fornitore descrive una sorgente raster a tile XYZ che il renderer (MapLibre)
// disegna con bearing e pitch. Per cambiare sorgente basta aggiungere qui una voce
// e passare --provider <nome>.
//
// LICENZE: "google" va bene SOLO per il prototipo personale (le immagini Google
// non si possono usare in un prodotto pubblico). Per la produzione usare un
// fornitore con licenza adatta, es. Mapbox (satellite raster tiles o Static Images
// API, che supporta già bearing e pitch).

export const providers = {
  google: {
    label: 'Google satellite (solo prototipo personale)',
    tiles: [0, 1, 2, 3].map((i) => `https://khms${i}.google.com/kh/v=1018?x={x}&y={y}&z={z}`),
    tileSize: 256,
    maxzoom: 20,
    attribution: 'Immagini © Google, Airbus, Maxar Technologies',
  },
  esri: {
    label: 'Esri World Imagery',
    tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
    tileSize: 256,
    maxzoom: 18, // oltre lo zoom 18 in molte zone (es. Thailandia rurale) restituisce "Map data not yet available"
    attribution: 'Immagini © Esri, Maxar, Earthstar Geographics',
  },
  // Esempio per il futuro (serve un token, richiede ok prima di creare account):
  // mapbox: {
  //   label: 'Mapbox Satellite',
  //   tiles: [`https://api.mapbox.com/v4/mapbox.satellite/{z}/{x}/{y}@2x.jpg90?access_token=${process.env.MAPBOX_TOKEN}`],
  //   tileSize: 512,
  //   maxzoom: 22,
  //   attribution: '© Mapbox © OpenStreetMap © Maxar',
  // },
};

export function getProvider(name) {
  const p = providers[name];
  if (!p) throw new Error(`Fornitore sconosciuto: ${name}. Disponibili: ${Object.keys(providers).join(', ')}`);
  return { name, ...p };
}
