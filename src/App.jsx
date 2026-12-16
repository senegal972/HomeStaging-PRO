import React, { useState, useRef, useEffect } from 'react';
import { initializeApp } from 'firebase/app';
import {
  getAuth, signInAnonymously, onAuthStateChanged,
  GoogleAuthProvider, signInWithPopup, signOut
} from 'firebase/auth';
import {
  getFirestore, collection, onSnapshot,
  addDoc, serverTimestamp
} from 'firebase/firestore';
import {
  Upload, ImageIcon, Sparkles, AlertCircle, Loader2, Download,
  Home, Sofa, Brush, History, LogOut, Lock, TreePine,
  Eraser, Layout, Hammer, Boxes, PlusCircle, RefreshCcw,
  KeyRound, Eye, EyeOff, X, CheckCircle2, SplitSquareHorizontal, BarChart3,
  MapPin, Pencil, Undo2, Trash2, Check, Map, Maximize2, Camera, Receipt
} from 'lucide-react';
import CompareSlider from './CompareSlider';
import ZoneDraw from './ZoneDraw';
import Lightbox from './Lightbox';
import CameraCapture from './CameraCapture';
import { useUnsavedGuard } from './useUnsavedGuard';
import { chargerPont, facturerHomeStaging } from './facturation';
import {
  loadImage, parseRooms, cropRoom, recomposite, inBatches,
  ANALYZE_ROOMS_PROMPT, ANALYZE_SITE_PROMPT, parseSite,
  furnishRoomPrompt, render3dPrompt, roomMapText, outdoorMapText
} from './floorplan';

// === CONFIGURATION Firebase ===
const FIREBASE_CONFIGURED = !!(
  import.meta.env.VITE_FIREBASE_API_KEY &&
  import.meta.env.VITE_FIREBASE_PROJECT_ID
);

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "placeholder",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "placeholder.firebaseapp.com",
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || "placeholder",
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || "placeholder.appspot.com",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "000000000000",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "1:000000000000:web:placeholder"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const appId = 'maison-ia-prive';

// === CONFIGURATION Gemini ===
const GEMINI_API_KEY_DEFAULT = import.meta.env.VITE_GEMINI_API_KEY || "";
const LS_KEY = 'homestaging_gemini_key';

// === Validation upload ===
const MAX_RAW_UPLOAD_MB = 15;
const MAX_REFERENCE_IMAGES = 3;

// === Variantes IA ===
// Hints NON-structurels : varient déco/palette/lumière SANS toucher murs, pièces, structure.
// (Les anciens hints "different layout / creative composition" provoquaient des dérives :
// pièces divisées, salon transformé en chambre, etc.)
const VARIANT_COUNT = 4;
const VARIANT_HINTS = [
  '',
  ' Variation: warmer color palette and softer lighting only — keep the exact same structure, walls and layout.',
  ' Variation: different furniture pieces and materials only — do not alter structure, walls or room boundaries.',
  ' Variation: different textures and decorative accents only — keep structure, walls and room count identical.',
];

// Verrou structurel : empêche l'IA d'ajouter/supprimer/diviser/fusionner des pièces ou murs.
const STRUCTURE_LOCK = " STRICT STRUCTURAL CONSTRAINTS: Preserve the existing architecture exactly — same walls, same number of rooms, same room boundaries, same doors and windows. Keep every existing text label unchanged and in place. NEVER split, merge, add, or remove rooms or walls. NEVER convert a room into a different type of room unless explicitly instructed in the details.";

// Noms de code publics des modèles image Google.
const MODEL_LABELS = {
  'gemini-3-pro-image-preview': 'Nano Banana Pro',
  'gemini-2.5-flash-image': 'Nano Banana',
  'gemini-2.0-flash-preview-image-generation': 'Gemini 2.0 Image',
};
const modelLabel = (id) => (id ? (MODEL_LABELS[id] || id) : null);

// === Compression image côté client ===
// Redimensionne à 1600px max + JPEG q=0.85 pour rester sous la limite payload Netlify (~6 MB)
async function compressImage(file, maxDim = 1600, quality = 0.85) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Lecture fichier impossible."));
    reader.onload = e => {
      const img = new Image();
      img.onerror = () => reject(new Error("Image invalide."));
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob(blob => {
          if (!blob) return reject(new Error("Compression échouée."));
          const compressed = new File([blob], file.name.replace(/\.[^/.]+$/, ".jpg"), { type: 'image/jpeg' });
          resolve(compressed);
        }, 'image/jpeg', quality);
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

// === Validation + conversion HEIC + compression, partagées pour tout upload ===
async function processUploadedFile(file, label) {
  const isHeic = file.name.toLowerCase().endsWith('.heic');
  if (!file.type.startsWith('image/') && !isHeic) {
    throw new Error(`Format ${label} non supporté. Utilisez JPG, PNG ou HEIC.`);
  }

  const sizeMB = file.size / (1024 * 1024);
  if (sizeMB > MAX_RAW_UPLOAD_MB) {
    throw new Error(`${label} trop volumineux (${sizeMB.toFixed(1)} Mo). Limite : ${MAX_RAW_UPLOAD_MB} Mo.`);
  }

  let fileToProcess = file;
  if (isHeic) {
    if (!window.heic2any) throw new Error(`Impossible de convertir ce fichier HEIC (${label}).`);
    const convertedBlob = await window.heic2any({ blob: file, toType: "image/jpeg", quality: 0.8 });
    const resultBlob = Array.isArray(convertedBlob) ? convertedBlob[0] : convertedBlob;
    fileToProcess = new File([resultBlob], file.name.replace(/\.[^/.]+$/, ".jpg"), { type: "image/jpeg" });
  }

  return compressImage(fileToProcess);
}

// === Styles prédéfinis par objectif ===
const STYLES_BY_OBJECTIVE = {
  declutter: [
    { id: 'empty-bright', label: 'Vide & lumineux', desc: 'Pièce vidée, murs blancs, lumière naturelle' },
    { id: 'showroom', label: 'Showroom', desc: 'Sol neutre, ambiance neuve, prêt à visiter' },
    { id: 'staging-ready', label: 'Prêt à meubler', desc: 'Espace nettoyé, fond neutre, mise en valeur volume' },
  ],
  furnish: [
    { id: 'scandinave', label: 'Scandinave', desc: 'Bois clair, blanc, lin, plantes vertes' },
    { id: 'tropical', label: 'Tropical chic', desc: 'Rotin, bois exotique, plantes luxuriantes, tons sable' },
    { id: 'contemporain', label: 'Contemporain luxe', desc: 'Lignes pures, marbre, laiton, velours, éclairage design' },
    { id: 'industriel', label: 'Industriel', desc: 'Métal noir, bois brut, briques, ampoules Edison' },
    { id: 'boheme', label: 'Bohème', desc: 'Textiles ethniques, macramé, bois flotté, terracotta' },
    { id: 'mediterraneen', label: 'Méditerranéen', desc: 'Blanc cassé, bleu, terre cuite, lin, céramique' },
  ],
  renovate: [
    { id: 'moderne', label: 'Moderne épuré', desc: 'Cuisine ouverte, sols grand format, peinture mate' },
    { id: 'tropical-chic', label: 'Tropical chic', desc: 'Bois exotique, ventilateurs, persiennes, tons clairs' },
    { id: 'haussmannien', label: 'Haussmannien', desc: 'Moulures, parquet point Hongrie, cheminée marbre' },
    { id: 'loft', label: 'Loft new-yorkais', desc: 'Béton ciré, verrière atelier, métal noir' },
    { id: 'japonais', label: 'Japandi', desc: 'Bois clair, ligne basse, papier de riz, zen' },
    { id: 'colonial', label: 'Colonial créole', desc: 'Bois sombre, persiennes, ventilateurs, charme antillais' },
  ],
  render3d: [
    { id: 'creole-moderne-3d', label: 'Créole moderne', desc: 'Toit pentu, varangue, persiennes, palette tropicale' },
    { id: 'contemporain-3d', label: 'Contemporain', desc: 'Volumes blancs, baies vitrées, toit plat' },
    { id: 'tropical-3d', label: 'Tropical', desc: 'Bois exotique, débords de toit, végétation luxuriante' },
    { id: 'mediterraneen-3d', label: 'Méditerranéen', desc: 'Façade ocre, tuiles, arcades, volets bois' },
  ],
  'build-from-plan': [
    { id: 'creole-moderne-3d', label: 'Créole moderne', desc: 'Toit pentu, varangue, persiennes, palette tropicale' },
    { id: 'contemporain-3d', label: 'Contemporain', desc: 'Volumes blancs, baies vitrées, toit plat' },
    { id: 'tropical-3d', label: 'Tropical', desc: 'Bois exotique, débords de toit, végétation luxuriante' },
    { id: 'mediterraneen-3d', label: 'Méditerranéen', desc: 'Façade ocre, tuiles, arcades, volets bois' },
  ],
  build: [
    { id: 'villa-contemporaine', label: 'Villa contemporaine', desc: 'Volumes blancs, baies vitrées, toit plat, piscine' },
    { id: 'bois-verre', label: 'Bois & verre', desc: 'Bardage bois, grandes ouvertures, toiture en pente' },
    { id: 'beton-brut', label: 'Béton brut', desc: 'Architecture brutaliste, lignes droites, terrasse plate' },
    { id: 'creole-moderne', label: 'Créole moderne', desc: 'Toit pentu, varangue, persiennes, palette tropicale' },
    { id: 'mediterraneen-build', label: 'Méditerranéen', desc: 'Façade ocre, tuiles, arcades, volets bois' },
  ],
  implant: [
    { id: 'terrain-plat', label: 'Terrain plat', desc: 'Implantation de plain-pied, accès direct, jardin autour' },
    { id: 'terrain-pente', label: 'Terrain en pente', desc: 'Soubassement ou pilotis adaptés au dénivelé du terrain' },
    { id: 'creole-implant', label: 'Créole tropicale', desc: 'Varangue, toit pentu, intégration climat tropical' },
  ],
};

// Options d'affinage structurées par catégorie, injectées dans le prompt.
// Chaque chip a `id`, `label` (FR, UI), `prompt` (EN, segment pour Gemini).
// Row rapide = quelques chips essentiels ; modal "Plus d'options" = catégories complètes.
const REFINE_CATEGORIES_BY_OBJECTIVE = {
  declutter: [
    { cat: 'Nettoyage', chips: [
      { id: 'clean-floor', label: 'Sols nettoyés', prompt: 'spotless clean floors, no dust, no stains' },
      { id: 'wiped-surfaces', label: 'Surfaces essuyées', prompt: 'all surfaces wiped clean and dust-free' },
      { id: 'no-decor', label: 'Zéro décoration', prompt: 'no decorative objects, no wall art, no plants' },
      { id: 'no-personal', label: 'Objets personnels retirés', prompt: 'all personal items removed (photos, clothes, toys)' },
    ]},
    { cat: 'Murs & sols', chips: [
      { id: 'white-walls', label: 'Murs blancs', prompt: 'freshly painted white walls' },
      { id: 'neutral-walls', label: 'Murs neutres', prompt: 'neutral beige or light grey walls' },
      { id: 'neutral-floor', label: 'Sol neutre', prompt: 'neutral light wood or beige tile floor' },
      { id: 'light-wood-floor', label: 'Parquet clair', prompt: 'light wood flooring' },
    ]},
    { cat: 'Lumière', chips: [
      { id: 'bright-light', label: 'Lumière vive', prompt: 'bright natural daylight, well-lit space' },
      { id: 'open-curtains', label: 'Rideaux ouverts', prompt: 'curtains and blinds fully open' },
      { id: 'no-curtains', label: 'Sans rideaux', prompt: 'no curtains, bare windows' },
    ]},
  ],
  furnish: [
    { cat: 'Ambiance', chips: [
      { id: 'cozy', label: 'Cosy', prompt: 'warm cozy atmosphere, soft textiles' },
      { id: 'minimal', label: 'Minimaliste', prompt: 'minimalist layout, few essential pieces, uncluttered' },
      { id: 'family', label: 'Familial', prompt: 'family-friendly layout, practical and welcoming' },
      { id: 'luxurious', label: 'Luxueux', prompt: 'luxurious high-end feel, premium materials' },
      { id: 'zen', label: 'Zen', prompt: 'calm zen atmosphere, natural materials, soft lines' },
      { id: 'vibrant', label: 'Chaleureux', prompt: 'warm and vibrant atmosphere' },
    ]},
    { cat: 'Mobilier', chips: [
      { id: 'sofa-fabric', label: 'Canapé tissu', prompt: 'fabric sofa in neutral tones' },
      { id: 'sofa-leather', label: 'Canapé cuir', prompt: 'leather sofa, elegant and durable' },
      { id: 'coffee-table', label: 'Table basse bois', prompt: 'wooden coffee table at the center' },
      { id: 'dining-table', label: 'Table à manger', prompt: 'dining table with chairs' },
      { id: 'bookshelf', label: 'Bibliothèque', prompt: 'tall bookshelf against a wall' },
      { id: 'sideboard', label: 'Buffet / console', prompt: 'low sideboard or console against a wall' },
      { id: 'no-tv', label: 'Sans TV', prompt: 'no television visible' },
      { id: 'with-tv', label: 'TV murale', prompt: 'wall-mounted flat-screen TV' },
    ]},
    { cat: 'Matériaux', chips: [
      { id: 'wood-furniture', label: 'Bois naturel', prompt: 'natural wood furniture tones' },
      { id: 'dark-wood', label: 'Bois foncé', prompt: 'dark walnut or ebony wood finishes' },
      { id: 'metal-black', label: 'Métal noir', prompt: 'matte black metal accents' },
      { id: 'marble', label: 'Marbre', prompt: 'marble accents (table top, console)' },
      { id: 'rattan', label: 'Rotin', prompt: 'rattan and wicker furniture elements' },
    ]},
    { cat: 'Éclairage', chips: [
      { id: 'warm-light', label: 'Lumière chaude', prompt: 'warm ambient lighting, lamps, soft glow' },
      { id: 'cool-light', label: 'Lumière froide', prompt: 'cool white lighting, bright and modern' },
      { id: 'pendant-light', label: 'Suspension design', prompt: 'designer pendant light above the main area' },
      { id: 'floor-lamp', label: 'Lampadaire', prompt: 'elegant floor lamp in a corner' },
      { id: 'table-lamps', label: 'Lampes d’appoint', prompt: 'table lamps on side tables' },
    ]},
    { cat: 'Couleurs', chips: [
      { id: 'warm-tones', label: 'Tons chauds', prompt: 'warm palette: beige, terracotta, caramel' },
      { id: 'cool-tones', label: 'Tons froids', prompt: 'cool palette: white, grey, light blue' },
      { id: 'earth-tones', label: 'Tons terreux', prompt: 'earth tones: ochre, olive, clay' },
      { id: 'pastel', label: 'Pastel', prompt: 'soft pastel color accents' },
      { id: 'bold-accent', label: 'Accent coloré', prompt: 'one bold color accent (cushion, art)' },
    ]},
    { cat: 'Décoration', chips: [
      { id: 'plants', label: 'Plantes vertes', prompt: 'add several green indoor plants' },
      { id: 'rug', label: 'Tapis', prompt: 'add a large area rug under the main furniture' },
      { id: 'art', label: 'Oeuvres murales', prompt: 'add tasteful wall art and framed pictures' },
      { id: 'curtains', label: 'Rideaux lin', prompt: 'add linen curtains at the windows' },
      { id: 'mirror', label: 'Miroir', prompt: 'large decorative mirror on a wall' },
      { id: 'cushions', label: 'Coussins', prompt: 'decorative cushions on the sofa' },
      { id: 'throw-blanket', label: 'Plaid', prompt: 'a throw blanket draped on the sofa' },
    ]},
  ],
  renovate: [
    { cat: 'Sols', chips: [
      { id: 'parquet', label: 'Parquet chêne', prompt: 'oak parquet flooring, herringbone or straight' },
      { id: 'parquet-point', label: 'Point de Hongrie', prompt: 'herringbone oak parquet flooring' },
      { id: 'tile', label: 'Carrelage grand format', prompt: 'large-format porcelain tile flooring' },
      { id: 'concrete-floor', label: 'Béton ciré', prompt: 'polished concrete flooring' },
      { id: 'vinyl', label: 'Lame PVC', prompt: 'luxury vinyl plank flooring' },
    ]},
    { cat: 'Murs & peinture', chips: [
      { id: 'mat-paint', label: 'Peinture mate', prompt: 'matte paint finish on walls' },
      { id: 'satin-paint', label: 'Peinture satinée', prompt: 'satin finish paint on walls' },
      { id: 'wall-panel', label: 'Lambris bois', prompt: 'wooden wall paneling accent' },
      { id: 'wall-stone', label: 'Pierre apparente', prompt: 'exposed stone accent wall' },
      { id: 'molding', label: 'Moulures', prompt: 'classic crown moldings' },
    ]},
    { cat: 'Éclairage', chips: [
      { id: 'spots', label: 'Spots LED', prompt: 'recessed LED ceiling spotlights' },
      { id: 'cove-light', label: 'Corniche lumineuse', prompt: 'indirect LED cove lighting around the ceiling' },
      { id: 'pendant-reno', label: 'Suspension', prompt: 'designer pendant light fixture' },
    ]},
    { cat: 'Agencement', chips: [
      { id: 'open-kitchen', label: 'Cuisine ouverte', prompt: 'open-plan kitchen layout' },
      { id: 'kitchen-island', label: 'Îlot central', prompt: 'central kitchen island with seating' },
      { id: 'walk-in-shower', label: 'Douche à l’italienne', prompt: 'walk-in shower with glass panel' },
    ]},
    { cat: 'Couleurs', chips: [
      { id: 'warm-tones-r', label: 'Tons chauds', prompt: 'warm color palette: beige, terracotta, wood' },
      { id: 'cool-tones-r', label: 'Tons froids', prompt: 'cool color palette: white, grey, light blue' },
      { id: 'monochrome', label: 'Monochrome', prompt: 'monochromatic white and grey palette' },
      { id: 'high-end', label: 'Haut de gamme', prompt: 'high-end premium materials and finishes' },
    ]},
  ],
  build: [
    { cat: 'Extensions', chips: [
      { id: 'pool', label: 'Piscine', prompt: 'add an outdoor swimming pool' },
      { id: 'terrace', label: 'Terrasse bois', prompt: 'add a wooden deck terrace' },
      { id: 'pergola', label: 'Pergola', prompt: 'add a pergola with climbing plants' },
      { id: 'garage', label: 'Garage', prompt: 'add an attached garage' },
      { id: 'carport', label: 'Carport', prompt: 'add an open carport for vehicles' },
      { id: 'veranda', label: 'Véranda', prompt: 'add a glass veranda extension' },
    ]},
    { cat: 'Façade', chips: [
      { id: 'large-windows', label: 'Grandes baies', prompt: 'large glass windows and sliding doors' },
      { id: 'wood-cladding', label: 'Bardage bois', prompt: 'wooden cladding on the facade' },
      { id: 'white-render', label: 'Enduit blanc', prompt: 'smooth white rendered facade' },
    ]},
    { cat: 'Extérieur', chips: [
      { id: 'garden', label: 'Jardin paysager', prompt: 'landscaped garden around the building' },
      { id: 'driveway', label: 'Allée pavée', prompt: 'paved driveway from the road' },
      { id: 'outdoor-light', label: 'Éclairage extérieur', prompt: 'soft outdoor landscape lighting' },
    ]},
  ],
  implant: [
    { cat: 'Terrain', chips: [
      { id: 'garden-around', label: 'Jardin autour', prompt: 'landscaped garden surrounding the building' },
      { id: 'tropical-veg', label: 'Végétation tropicale', prompt: 'tropical vegetation: palm trees, flamboyants' },
      { id: 'lawn', label: 'Pelouse', prompt: 'manicured lawn around the building' },
      { id: 'fence', label: 'Clôture', prompt: 'low perimeter fence or hedge around the plot' },
    ]},
    { cat: 'Accès', chips: [
      { id: 'access-path', label: 'Allée d’accès', prompt: 'paved access path from the road to the entrance' },
      { id: 'parking', label: 'Parking', prompt: 'parking area for one or two vehicles' },
      { id: 'gate', label: 'Portail', prompt: 'entrance gate at the property line' },
    ]},
  ],
  render3d: [
    { cat: 'Éléments', chips: [
      { id: 'pool-3d', label: 'Piscine', prompt: 'swimming pool in front of the house' },
      { id: 'varangue', label: 'Varangue', prompt: 'wide covered varangue / veranda' },
      { id: 'persiennes', label: 'Persiennes', prompt: 'wooden louvered shutters (persiennes)' },
      { id: 'tropical-veg', label: 'Végétation tropicale', prompt: 'tropical vegetation around the house' },
      { id: 'terrace-3d', label: 'Terrasse', prompt: 'wooden terrace deck' },
      { id: 'carport-3d', label: 'Carport', prompt: 'open carport attached to the house' },
    ]},
  ],
  'build-from-plan': [
    { cat: 'Éléments', chips: [
      { id: 'pool-bfp', label: 'Piscine', prompt: 'swimming pool in front of the house' },
      { id: 'varangue-bfp', label: 'Varangue', prompt: 'wide covered varangue / veranda' },
      { id: 'persiennes-bfp', label: 'Persiennes', prompt: 'wooden louvered shutters (persiennes)' },
      { id: 'tropical-veg-bfp', label: 'Végétation tropicale', prompt: 'tropical vegetation around the house' },
      { id: 'terrace-bfp', label: 'Terrasse', prompt: 'wooden terrace deck' },
      { id: 'carport-bfp', label: 'Carport', prompt: 'open carport attached to the house' },
    ]},
  ],
};

// IDs des chips affichés dans la rangée rapide sous Précisions (par objectif).
const QUICK_CHIP_IDS_BY_OBJECTIVE = {
  declutter: ['clean-floor', 'white-walls', 'bright-light', 'open-curtains', 'neutral-floor', 'no-decor'],
  furnish: ['cozy', 'minimal', 'plants', 'warm-light', 'wood-furniture', 'rug', 'art', 'no-tv'],
  renovate: ['parquet', 'tile', 'mat-paint', 'spots', 'open-kitchen', 'warm-tones-r', 'cool-tones-r', 'high-end'],
  build: ['pool', 'terrace', 'pergola', 'garden', 'garage', 'large-windows'],
  implant: ['garden-around', 'access-path', 'parking', 'tropical-veg', 'fence'],
  render3d: ['pool-3d', 'varangue', 'persiennes', 'tropical-veg', 'terrace-3d'],
  'build-from-plan': ['pool-bfp', 'varangue-bfp', 'persiennes-bfp', 'tropical-veg-bfp', 'terrace-bfp'],
};

// Aplatit toutes les chips d'un objectif (pour résolution par id).
const flattenChips = (objective) => {
  const cats = REFINE_CATEGORIES_BY_OBJECTIVE[objective] || [];
  return cats.flatMap(c => c.chips);
};

// Chips contextuels par type de pièce détecté par l'IA (objectif "furnish" surtout).
// Pour que les chips restent résolvables en prompt, on les ajoute au pool.
const ROOM_SPECIFIC_CHIPS = {
  salon: [
    { id: 'r-sofa-sectional', label: 'Canapé d’angle', prompt: 'large sectional sofa for the living room' },
    { id: 'r-sofa-2seat', label: 'Canapé 2 places', prompt: 'compact two-seater sofa' },
    { id: 'r-armchairs', label: 'Fauteuils', prompt: 'a pair of accent armchairs' },
    { id: 'r-coffee-table-round', label: 'Table basse ronde', prompt: 'round coffee table' },
    { id: 'r-tv-unit', label: 'Meuble TV', prompt: 'low TV media console' },
    { id: 'r-bookshelf', label: 'Bibliothèque', prompt: 'open bookshelf against the wall' },
    { id: 'r-fireplace', label: 'Cheminée', prompt: 'modern fireplace as a focal point' },
    { id: 'r-reading-corner', label: 'Coin lecture', prompt: 'cozy reading corner with lamp and chair' },
  ],
  cuisine: [
    { id: 'r-island', label: 'Îlot central', prompt: 'central kitchen island with stools' },
    { id: 'r-barstools', label: 'Tabourets de bar', prompt: 'bar stools along the counter' },
    { id: 'r-pendant-cook', label: 'Suspensions au-dessus', prompt: 'pendant lights hanging above the island' },
    { id: 'r-open-shelves', label: 'Étagères ouvertes', prompt: 'open wooden shelves with dishes' },
    { id: 'r-marble-counter', label: 'Plan marbre', prompt: 'marble kitchen countertop' },
    { id: 'r-wood-counter', label: 'Plan bois', prompt: 'wooden butcher-block countertop' },
    { id: 'r-matte-cabinets', label: 'Façades mates', prompt: 'matte finish cabinet fronts' },
    { id: 'r-metro-tile', label: 'Carrelage métro', prompt: 'white metro tile backsplash' },
  ],
  chambre: [
    { id: 'r-bed-double', label: 'Lit double', prompt: 'queen or king size double bed' },
    { id: 'r-bed-single', label: 'Lit simple', prompt: 'single bed' },
    { id: 'r-headboard', label: 'Tête de lit capitonnée', prompt: 'upholstered headboard' },
    { id: 'r-nightstands', label: 'Tables de chevet', prompt: 'matching nightstands with lamps' },
    { id: 'r-wardrobe', label: 'Dressing', prompt: 'large wardrobe or built-in closet' },
    { id: 'r-cozy-bedding', label: 'Linge cosy', prompt: 'layered cozy bedding with cushions and throw' },
    { id: 'r-bedroom-rug', label: 'Tapis moelleux', prompt: 'soft rug at the foot of the bed' },
  ],
  'salle-de-bain': [
    { id: 'r-walk-in-shower', label: 'Douche italienne', prompt: 'walk-in shower with glass panel' },
    { id: 'r-bathtub', label: 'Baignoire îlot', prompt: 'freestanding bathtub' },
    { id: 'r-double-sink', label: 'Double vasque', prompt: 'double vanity with two sinks' },
    { id: 'r-marble-bath', label: 'Marbre', prompt: 'marble bathroom finishes' },
    { id: 'r-mirror-lit', label: 'Miroir lumineux', prompt: 'backlit LED bathroom mirror' },
    { id: 'r-towels', label: 'Linge blanc', prompt: 'neatly folded white towels on display' },
  ],
  bureau: [
    { id: 'r-desk', label: 'Bureau bois', prompt: 'wooden desk facing the window' },
    { id: 'r-office-chair', label: 'Chaise ergonomique', prompt: 'ergonomic office chair' },
    { id: 'r-office-shelves', label: 'Étagères murales', prompt: 'wall-mounted shelves with books' },
    { id: 'r-desk-lamp', label: 'Lampe de bureau', prompt: 'elegant desk lamp' },
    { id: 'r-pinboard', label: 'Tableau mural', prompt: 'cork pinboard or whiteboard on the wall' },
  ],
  'salle-a-manger': [
    { id: 'r-dining-6', label: 'Table 6 personnes', prompt: 'dining table for six' },
    { id: 'r-dining-chairs', label: 'Chaises assorties', prompt: 'set of matching dining chairs' },
    { id: 'r-pendant-dining', label: 'Suspension centrale', prompt: 'statement pendant light above the table' },
    { id: 'r-sideboard-dining', label: 'Buffet', prompt: 'sideboard against the wall' },
  ],
  entree: [
    { id: 'r-console', label: 'Console', prompt: 'slim console table' },
    { id: 'r-coat-rack', label: 'Portemanteau', prompt: 'wall-mounted coat rack' },
    { id: 'r-shoe-storage', label: 'Range-chaussures', prompt: 'low shoe storage bench' },
    { id: 'r-entry-mirror', label: 'Miroir entrée', prompt: 'tall mirror in the entryway' },
  ],
  exterieur: [
    { id: 'r-outdoor-sofa', label: 'Salon de jardin', prompt: 'outdoor lounge furniture with cushions' },
    { id: 'r-dining-outdoor', label: 'Table extérieure', prompt: 'outdoor dining table and chairs' },
    { id: 'r-bbq', label: 'Barbecue', prompt: 'outdoor barbecue area' },
    { id: 'r-hammock', label: 'Hamac', prompt: 'hammock between two trees' },
    { id: 'r-tropical', label: 'Plantes tropicales', prompt: 'lush tropical plants' },
  ],
};

const ROOM_LABELS = {
  salon: 'Salon',
  cuisine: 'Cuisine',
  chambre: 'Chambre',
  'salle-de-bain': 'Salle de bain',
  bureau: 'Bureau',
  'salle-a-manger': 'Salle à manger',
  entree: 'Entrée',
  exterieur: 'Extérieur',
};

const DETECT_ROOM_PROMPT = `Tu analyses une photo d'intérieur ou d'extérieur immobilier. Réponds par UN SEUL mot parmi cette liste exacte : salon, cuisine, chambre, salle-de-bain, bureau, salle-a-manger, entree, exterieur, autre. Rien d'autre, aucune explication, aucune ponctuation.`;

// Atelier Mobilier : templates de meubles sur mesure par pièce, à construire
// dans une zone dessinée par l'utilisateur sur la photo. Chaque template a :
// - `label` FR (UI)
// - `prompt` EN (segment Gemini décrivant le meuble à construire)
// Les fonctions à intégrer et les contraintes de forme viennent de deux
// dictionnaires séparés et s'ajoutent au prompt.
const CUSTOM_FURNITURE_BY_ROOM = {
  cuisine: [
    { id: 'cf-island-base', label: 'Meuble sous îlot central', prompt: 'a custom built-in cabinet integrated under the kitchen island / breakfast bar countertop' },
    { id: 'cf-under-counter', label: 'Meuble sous plan de travail', prompt: 'a custom built-in cabinet under the main kitchen countertop' },
    { id: 'cf-column', label: 'Colonne rangement', prompt: 'a tall built-in storage column against the wall' },
    { id: 'cf-pantry', label: 'Garde-manger intégré', prompt: 'a built-in pantry cabinet' },
    { id: 'cf-bar', label: 'Bar / coin repas', prompt: 'a built-in bar counter with integrated storage' },
  ],
  salon: [
    { id: 'cf-tv-wall', label: 'Meuble TV mural', prompt: 'a custom built-in media wall unit with integrated TV spot' },
    { id: 'cf-library-wall', label: 'Bibliothèque murale', prompt: 'a floor-to-ceiling built-in bookshelf wall' },
    { id: 'cf-sideboard', label: 'Buffet bas', prompt: 'a long low built-in sideboard against the wall' },
    { id: 'cf-bench-storage', label: 'Banc coffre', prompt: 'a built-in bench with hidden storage underneath' },
    { id: 'cf-cornerdesk', label: 'Bureau d’angle intégré', prompt: 'a built-in corner desk unit' },
  ],
  chambre: [
    { id: 'cf-headboard-storage', label: 'Tête de lit avec rangement', prompt: 'a built-in headboard with integrated shelves and storage on both sides' },
    { id: 'cf-closet', label: 'Dressing intégré', prompt: 'a full built-in wardrobe / walk-in closet along the wall' },
    { id: 'cf-desk-nook', label: 'Bureau en niche', prompt: 'a built-in desk nook with shelves above' },
    { id: 'cf-under-window', label: 'Banquette sous fenêtre', prompt: 'a built-in window seat with storage underneath' },
  ],
  'salle-de-bain': [
    { id: 'cf-vanity', label: 'Meuble vasque sur mesure', prompt: 'a custom built-in vanity unit with integrated sink and storage' },
    { id: 'cf-niches', label: 'Niches de rangement', prompt: 'built-in recessed storage niches in the walls' },
    { id: 'cf-linen', label: 'Colonne à linge', prompt: 'a tall built-in linen storage column' },
  ],
  bureau: [
    { id: 'cf-wall-desk', label: 'Bureau mural intégré', prompt: 'a custom wall-mounted built-in desk' },
    { id: 'cf-shelves-wall', label: 'Mur d’étagères', prompt: 'a floor-to-ceiling wall of built-in shelves' },
    { id: 'cf-cabinet', label: 'Meuble bas de rangement', prompt: 'a low built-in storage cabinet' },
  ],
  'salle-a-manger': [
    { id: 'cf-buffet', label: 'Buffet encastré', prompt: 'a long built-in sideboard / buffet along the wall' },
    { id: 'cf-wine', label: 'Cave à vin intégrée', prompt: 'a built-in wine storage cabinet' },
    { id: 'cf-bench-dining', label: 'Banquette intégrée', prompt: 'a built-in banquette seating along the wall' },
  ],
  entree: [
    { id: 'cf-entry-storage', label: 'Vestiaire sur mesure', prompt: 'a custom built-in entryway unit with coat hooks, bench and shoe storage' },
    { id: 'cf-shoe-wall', label: 'Mur à chaussures', prompt: 'a built-in shoe storage wall' },
  ],
  exterieur: [
    { id: 'cf-outdoor-kitchen', label: 'Cuisine d’été', prompt: 'a built-in outdoor summer kitchen with countertop and grill' },
    { id: 'cf-planter-bench', label: 'Banc jardinière', prompt: 'a built-in bench with integrated planters' },
    { id: 'cf-pool-bar', label: 'Bar de piscine', prompt: 'a built-in poolside bar counter' },
  ],
  autre: [
    { id: 'cf-generic-cabinet', label: 'Meuble sur mesure', prompt: 'a custom built-in cabinet' },
    { id: 'cf-generic-shelves', label: 'Étagères intégrées', prompt: 'custom built-in shelving' },
    { id: 'cf-generic-bench', label: 'Banc intégré', prompt: 'a built-in bench with storage' },
  ],
};

// Fonctions / équipements à intégrer dans le meuble (multi-sélection).
const FURNITURE_FUNCTIONS = [
  { id: 'ff-fridge-drawer', label: 'Réfrigérateur tiroir', prompt: 'with a built-in refrigerator drawer' },
  { id: 'ff-freezer-drawer', label: 'Congélateur tiroir', prompt: 'with a built-in freezer drawer' },
  { id: 'ff-dishwasher', label: 'Lave-vaisselle', prompt: 'with an integrated dishwasher' },
  { id: 'ff-wine-cooler', label: 'Cave à vin', prompt: 'with a built-in wine cooler' },
  { id: 'ff-oven', label: 'Four encastré', prompt: 'with a built-in oven' },
  { id: 'ff-microwave', label: 'Micro-ondes', prompt: 'with a built-in microwave' },
  { id: 'ff-trash', label: 'Poubelle tri', prompt: 'with integrated sorting bins' },
  { id: 'ff-drawers', label: 'Tiroirs rangement', prompt: 'with multiple storage drawers' },
  { id: 'ff-shelves-inside', label: 'Étagères', prompt: 'with internal shelves' },
  { id: 'ff-doors-pull', label: 'Portes battantes', prompt: 'with hinged doors' },
  { id: 'ff-doors-slide', label: 'Portes coulissantes', prompt: 'with sliding doors' },
  { id: 'ff-sink', label: 'Évier intégré', prompt: 'with an integrated sink' },
  { id: 'ff-charging', label: 'Prises / recharge', prompt: 'with integrated power outlets and USB charging' },
  { id: 'ff-lighting', label: 'Éclairage LED', prompt: 'with integrated LED strip lighting' },
  { id: 'ff-books', label: 'Espace livres', prompt: 'with open shelves for books' },
  { id: 'ff-tv-slot', label: 'Emplacement TV', prompt: 'with a dedicated TV slot' },
];

// Contraintes de forme / implantation du meuble (multi-sélection).
const FURNITURE_CONSTRAINTS = [
  { id: 'fc-recessed', label: 'En renfoncement', prompt: 'the furniture must be recessed INTO the structure, flush with the outer surface, so it does not protrude and does not reduce usable space in front' },
  { id: 'fc-no-blocking-seats', label: 'Ne gêne pas les sièges', prompt: 'critical: the furniture MUST NOT block, touch or reduce leg room for the existing chairs / stools / seating already visible in the photo; keep the current seating fully usable with clear leg space' },
  { id: 'fc-side-access-right', label: 'Accès latéral droit', prompt: 'drawers, doors or appliances open on the RIGHT side of the unit, never on the front facing the seating' },
  { id: 'fc-side-access-left', label: 'Accès latéral gauche', prompt: 'drawers, doors or appliances open on the LEFT side of the unit, never on the front facing the seating' },
  { id: 'fc-back-access', label: 'Accès par l’arrière', prompt: 'drawers and doors open on the BACK side of the unit, opposite to the seating' },
  { id: 'fc-floor-to-ceiling', label: 'Du sol au plafond', prompt: 'the unit runs from floor to ceiling' },
  { id: 'fc-floating', label: 'Suspendu', prompt: 'the unit is wall-mounted and floating, with visible floor underneath' },
  { id: 'fc-match-existing', label: 'Assorti à l’existant', prompt: 'materials, color and finish must match the existing furniture already visible in the photo' },
  { id: 'fc-contrast', label: 'En contraste', prompt: 'the unit uses a contrasting material or color to stand out from the existing furniture' },
  { id: 'fc-minimal-depth', label: 'Profondeur réduite', prompt: 'keep the depth minimal, as thin as possible to maximize free space' },
  { id: 'fc-full-depth', label: 'Pleine profondeur', prompt: 'use the full available depth of the space' },
  { id: 'fc-preserve-path', label: 'Préserver circulation', prompt: 'keep the main walking path through the room completely free and unobstructed' },
];

export default function App() {
  const [user, setUser] = useState(null);
  const [mode, setMode] = useState('interior');
  const [objective, setObjective] = useState('declutter');
  const [styleId, setStyleId] = useState(null);
  const [refineChips, setRefineChips] = useState([]);
  const [showRefineModal, setShowRefineModal] = useState(false);
  const [detectedRoom, setDetectedRoom] = useState(null);
  const [isDetectingRoom, setIsDetectingRoom] = useState(false);
  const [customFurnitureType, setCustomFurnitureType] = useState(null);
  const [furnitureFunctions, setFurnitureFunctions] = useState([]);
  const [furnitureConstraints, setFurnitureConstraints] = useState([]);
  const [furnitureCustomSpec, setFurnitureCustomSpec] = useState('');
  const [showFurnitureWorkshop, setShowFurnitureWorkshop] = useState(false);
  const [preCleanZone, setPreCleanZone] = useState(true);
  const [zoneDimensions, setZoneDimensions] = useState('');
  const [selectedFile, setSelectedFile] = useState(null);
  const [originalPreview, setOriginalPreview] = useState(null);
  const [generatedImage, setGeneratedImage] = useState(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isConverting, setIsConverting] = useState(false);
  const [error, setError] = useState(null);
  const [prompt, setPrompt] = useState("");
  const [history, setHistory] = useState([]);
  const [showKeyModal, setShowKeyModal] = useState(false);
  const [userApiKey, setUserApiKey] = useState(() => localStorage.getItem(LS_KEY) || "");
  const [keyInput, setKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [keySaved, setKeySaved] = useState(false);
  const [compareMode, setCompareMode] = useState(false);
  const [variants, setVariants] = useState(null);
  const [selectedVariantIdx, setSelectedVariantIdx] = useState(0);
  const [referenceImages, setReferenceImages] = useState([]);
  const [isConvertingRef, setIsConvertingRef] = useState(false);
  const [drawMode, setDrawMode] = useState(false);
  const [drawTool, setDrawTool] = useState('brush');
  const [brushSize, setBrushSize] = useState(3);
  const [hasDrawing, setHasDrawing] = useState(false);
  const [planProgress, setPlanProgress] = useState(null);
  const [usedModel, setUsedModel] = useState(null);
  const [lightbox, setLightbox] = useState(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [factureMsg, setFactureMsg] = useState(null);

  // Pont de facturation chargé d'avance : la fenêtre doit s'ouvrir dans le geste de l'utilisateur.
  useEffect(() => { chargerPont().catch(() => {}); }, []);
  const facturer = () => {
    setFactureMsg(null);
    facturerHomeStaging({ designs: history, uid: user?.uid, onCreee: (f) => setFactureMsg('Facture ' + (f.ref || '') + ' créée.') })
      .catch((e) => setError(e.message));
  };

  const fileInputRef = useRef(null);
  const cameraInputRef = useRef(null);
  const refInputRef = useRef(null);
  const zoneDrawRef = useRef(null);

  // « Travail en cours » = tout ce qu'un retour arrière ferait perdre.
  // On protège pendant une génération, si une photo est chargée, si un rendu
  // existe, si l'utilisateur a tapé du texte, dessiné une zone, importé des
  // références, ou si des variantes sont en attente/prêtes.
  const hasWork = (
    isGenerating || isConverting || isConvertingRef || cameraOpen ||
    !!selectedFile || !!originalPreview || !!generatedImage ||
    !!variants || !!planProgress ||
    prompt.trim().length > 0 ||
    referenceImages.length > 0 ||
    hasDrawing
  );
  const { pendingExit, cancelExit, confirmExit } = useUnsavedGuard(hasWork);

  const effectiveApiKey = userApiKey || GEMINI_API_KEY_DEFAULT;

  const openKeyModal = () => {
    setKeyInput(userApiKey);
    setKeySaved(false);
    setShowKey(false);
    setShowKeyModal(true);
  };

  const saveKey = () => {
    const trimmed = keyInput.trim();
    setUserApiKey(trimmed);
    if (trimmed) localStorage.setItem(LS_KEY, trimmed);
    else localStorage.removeItem(LS_KEY);
    setKeySaved(true);
    setTimeout(() => setShowKeyModal(false), 1200);
  };

  const clearKey = () => {
    setUserApiKey("");
    setKeyInput("");
    localStorage.removeItem(LS_KEY);
    setKeySaved(false);
  };

  useEffect(() => {
    if (!FIREBASE_CONFIGURED) {
      setError("⚙️ Configuration manquante — Ajoutez vos variables d'environnement Firebase dans Netlify (Site settings → Environment variables), puis redéployez.");
      return;
    }
    const unsubscribeAuth = onAuthStateChanged(auth, (currentUser) => {
      setUser(currentUser);
      if (!currentUser) {
        signInAnonymously(auth).catch(err => {
          console.error("Erreur connexion anonyme:", err);
          setError("Problème d'initialisation Firebase. Vérifiez vos variables d'environnement.");
        });
      }
    });
    return () => unsubscribeAuth();
  }, []);

  useEffect(() => {
    if (!user || user.isAnonymous) {
      setHistory([]);
      return;
    }

    const userDesignsRef = collection(db, 'artifacts', appId, 'users', user.uid, 'designs');
    const unsubscribeSnapshot = onSnapshot(userDesignsRef, (snapshot) => {
      const docs = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      const sortedDocs = docs.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
      setHistory(sortedDocs);
    }, (err) => {
      console.error("Erreur Firestore (historique):", err);
    });

    return () => unsubscribeSnapshot();
  }, [user]);

  useEffect(() => {
    const script = document.createElement('script');
    script.src = "https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js";
    script.async = true;
    document.body.appendChild(script);
    return () => {
      if (document.body && script.parentNode) {
        document.body.removeChild(script);
      }
    };
  }, []);

  const handleLogin = async () => {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    try {
      await signInWithPopup(auth, provider);
    } catch (err) {
      console.error("Erreur login:", err);
      setError("Erreur de connexion Google. Vérifiez la configuration Firebase.");
    }
  };

  const handleLogout = () => signOut(auth);

  const resetAll = () => {
    setSelectedFile(null);
    setOriginalPreview(null);
    setGeneratedImage(null);
    setPrompt("");
    setStyleId(null);
    setCompareMode(false);
    setVariants(null);
    setSelectedVariantIdx(0);
    setReferenceImages([]);
    setDrawMode(false);
    setHasDrawing(false);
    setUsedModel(null);
    setLightbox(null);
    setPlanProgress(null);
    setError(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
    if (cameraInputRef.current) cameraInputRef.current.value = "";
    if (refInputRef.current) refInputRef.current.value = "";
  };

  const handleObjectiveChange = (newObj) => {
    setObjective(newObj);
    setStyleId(null);
    setRefineChips([]);
    setDetectedRoom(null);
    setCustomFurnitureType(null);
    setFurnitureFunctions([]);
    setFurnitureConstraints([]);
    setFurnitureCustomSpec('');
    setShowFurnitureWorkshop(false);
    setPreCleanZone(true);
    setZoneDimensions('');
  };

  const detectRoomType = async () => {
    if (!originalPreview || isDetectingRoom) return;
    setIsDetectingRoom(true);
    setError(null);
    try {
      const imageData = originalPreview.split(',')[1];
      const mimeType = (selectedFile && selectedFile.type) || 'image/jpeg';
      const res = await fetch('/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ analyze: true, prompt: DETECT_ROOM_PROMPT, mimeType, imageData, userApiKey: userApiKey || undefined })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Analyse impossible');
      const raw = (data.text || '').toLowerCase().trim();
      const match = Object.keys(ROOM_LABELS).find(k => raw.includes(k));
      setDetectedRoom(match || 'autre');
    } catch (e) {
      setError('Détection pièce : ' + (e.message || 'erreur inconnue'));
    } finally {
      setIsDetectingRoom(false);
    }
  };

  // La caméra native (getUserMedia) renvoie un File — on le passe dans le même
  // pipeline que le sélecteur de fichiers pour bénéficier de la compression,
  // du contrôle de taille et de la gestion HEIC en un seul endroit.
  const handleCameraCapture = async (file) => {
    setCameraOpen(false);
    if (!file) return;
    await handleFileChange({ target: { files: [file] } });
  };

  // Ouvre la caméra plein écran si getUserMedia est disponible ; sinon retombe
  // sur l'input capture natif (Safari desktop ancien, WebView restrictifs…).
  const openCamera = () => {
    if (navigator.mediaDevices?.getUserMedia) {
      setCameraOpen(true);
    } else {
      cameraInputRef.current?.click();
    }
  };

  const handleFileChange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;

    setGeneratedImage(null);
    setVariants(null);
    setDrawMode(false);
    setHasDrawing(false);
    setError(null);
    setIsConverting(true);

    try {
      const processed = await processUploadedFile(file, "de l'image");
      setSelectedFile(processed);
      const reader = new FileReader();
      reader.onloadend = () => setOriginalPreview(reader.result);
      reader.readAsDataURL(processed);
    } catch (err) {
      console.error("Erreur import image:", err);
      setError(err.message);
      if (fileInputRef.current) fileInputRef.current.value = "";
      if (cameraInputRef.current) cameraInputRef.current.value = "";
    } finally {
      setIsConverting(false);
    }
  };

  const handleReferenceChange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;

    if (referenceImages.length >= MAX_REFERENCE_IMAGES) {
      if (refInputRef.current) refInputRef.current.value = "";
      return;
    }

    setError(null);
    setIsConvertingRef(true);

    try {
      const label = objective === 'implant' ? 'de la photo du bâtiment' : 'du modèle';
      const processed = await processUploadedFile(file, label);
      const reader = new FileReader();
      reader.onloadend = () => {
        setReferenceImages(prev => [
          ...prev,
          { id: `${Date.now()}-${Math.random()}`, file: processed, preview: reader.result }
        ]);
      };
      reader.readAsDataURL(processed);
    } catch (err) {
      console.error("Erreur import référence:", err);
      setError(err.message);
    } finally {
      setIsConvertingRef(false);
      if (refInputRef.current) refInputRef.current.value = "";
    }
  };

  const removeReferenceImage = (id) => {
    setReferenceImages(prev => prev.filter(r => r.id !== id));
  };

  // === Pipeline plan 2D : analyse -> crop par pièce -> aménagement isolé -> recomposition ===
  // Le modèle ne voit jamais le plan entier : impossible pour lui d'inventer des murs,
  // de vider le salon ou de meubler l'extérieur. Les murs finaux sont ceux du plan source.
  const runFloorplanPipeline = async () => {
    const imageData = originalPreview.split(',')[1];
    const mimeType = selectedFile.type;
    const referenceImagesPayload = referenceImages.map(r => ({
      data: r.preview.split(',')[1],
      mimeType: r.file.type
    }));
    const selectedStyle = (STYLES_BY_OBJECTIVE[objective] || []).find(s => s.id === styleId);
    const styleClause = selectedStyle ? ` Style: ${selectedStyle.label} — ${selectedStyle.desc}.` : "";
    const refClause = referenceImagesPayload.length > 0
      ? " Reference photo(s) are provided: draw inspiration from their materials and color palette only."
      : "";
    const extraDetails = prompt.trim() ? ` Additional details: ${prompt.trim()}.` : "";

    // --- Passe 1 : lecture du plan, boîtes + meubles par pièce ---
    setPlanProgress({ phase: 'analyse', done: 0, total: 0 });
    const ares = await fetch('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ analyze: true, prompt: ANALYZE_ROOMS_PROMPT, mimeType, imageData, userApiKey: userApiKey || undefined })
    });
    const adata = await ares.json();
    if (!ares.ok) throw new Error(adata.error || "Analyse du plan impossible.");

    const allRooms = parseRooms(adata.text);
    // Seules les pièces à meubler passent dans la génération...
    const rooms = allRooms.filter(r => r.furniture);
    if (rooms.length === 0) {
      throw new Error("Aucune pièce détectée sur ce plan. Vérifiez que les pièces sont fermées et étiquetées.");
    }
    // ...mais TOUS les labels sont ré-estampés : le crop d'une pièce déborde sur ses
    // voisines (marge de contexte), donc même le label d'un couloir non meublé peut
    // être abîmé au passage.
    const labelBoxes = allRooms.map(r => r.labelBox).filter(Boolean);

    // --- Découpe des pièces sur le plan source ---
    const baseImg = await loadImage(originalPreview);
    const jobs = [];
    for (const room of rooms) {
      const cropped = cropRoom(baseImg, room.box);
      if (cropped) jobs.push({ room, cropped });
    }
    if (jobs.length === 0) throw new Error("Découpe des pièces impossible (boîtes invalides).");

    setPlanProgress({ phase: 'amenagement', done: 0, total: jobs.length });
    let done = 0;

    // --- Passe 2 : aménagement, une pièce à la fois ---
    const placements = await inBatches(jobs, 3, async ({ room, cropped }) => {
      try {
        const res = await fetch('/api/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: furnishRoomPrompt(room.label, room.furniture + extraDetails, styleClause, refClause),
            mimeType: 'image/jpeg',
            imageData: cropped.dataUrl.split(',')[1],
            referenceImages: referenceImagesPayload,
            userApiKey: userApiKey || undefined
          })
        });
        const data = await res.json();
        if (!res.ok || !data.imageData) throw new Error(data.error || "pas d'image");
        if (data.model) setUsedModel(data.model);
        return {
          imageDataUrl: `data:${data.mimeType || 'image/png'};base64,${data.imageData}`,
          crop: cropped.crop,
          core: cropped.core,
        };
      } catch (err) {
        console.error(`Pièce "${room.label}" échouée:`, err);
        return null; // pièce laissée telle quelle dans le plan final
      } finally {
        done += 1;
        setPlanProgress({ phase: 'amenagement', done, total: jobs.length });
      }
    });

    const ok = placements.filter(Boolean);
    if (ok.length === 0) throw new Error("Aucune pièce n'a pu être aménagée.");

    // --- Recomposition sur le plan original (murs intacts, labels ré-estampés) ---
    setPlanProgress({ phase: 'recomposition', done: jobs.length, total: jobs.length });
    const finalImage = await recomposite(originalPreview, ok, labelBoxes);
    setGeneratedImage(finalImage);

    if (ok.length < jobs.length) {
      setError(`${jobs.length - ok.length} pièce(s) sur ${jobs.length} n'ont pas pu être aménagées et sont restées vides.`);
    }

    if (user && !user.isAnonymous) {
      try {
        await addDoc(collection(db, 'artifacts', appId, 'users', user.uid, 'designs'), {
          before: originalPreview,
          after: finalImage,
          prompt: prompt || "Plan 2D aménagé",
          mode: 'floorplan',
          objective,
          styleId: styleId || null,
          createdAt: serverTimestamp()
        });
      } catch (fireErr) {
        console.error("Erreur sauvegarde Firestore:", fireErr);
      }
    }
  };

  // === Plan 2D -> rendu 3D axonométrique ===
  // La géométrie est d'abord LUE sur le plan (passe 1) puis imposée par écrit au modèle.
  // Sans cette carte il reconstruit une maison plausible mais pas la tienne.
  const runRender3d = async () => {
    const imageData = originalPreview.split(',')[1];
    const mimeType = selectedFile.type;
    const referenceImagesPayload = referenceImages.map(r => ({
      data: r.preview.split(',')[1],
      mimeType: r.file.type
    }));
    const selectedStyle = (STYLES_BY_OBJECTIVE[objective] || []).find(s => s.id === styleId);
    const styleClause = selectedStyle ? ` Architectural style: ${selectedStyle.label} — ${selectedStyle.desc}.` : "";
    const refClause = referenceImagesPayload.length > 0
      ? " Reference photo(s) are provided: draw inspiration from their architectural style, materials and colour palette."
      : "";
    const details = prompt.trim() ? `\n\nAdditional requirements: ${prompt.trim()}` : "";

    // Passe 1 : lecture de la géométrie — pièces ET zones extérieures (terrasse, piscine…).
    // Prompt élargi pour ne plus ignorer les terrasses, piscines, jardins qui étaient
    // absents du rendu précédent parce que le prompt les excluait explicitement.
    setPlanProgress({ phase: 'analyse', done: 0, total: 0 });
    let roomsClause = "", outdoorClause = "";
    try {
      const ares = await fetch('/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ analyze: true, prompt: ANALYZE_SITE_PROMPT, mimeType, imageData, userApiKey: userApiKey || undefined })
      });
      const adata = await ares.json();
      if (ares.ok && adata.text) {
        const { rooms, outdoor } = parseSite(adata.text);
        roomsClause = roomMapText(rooms);
        outdoorClause = outdoorMapText(outdoor);
      }
    } catch (err) {
      // Sans la carte le rendu reste possible, simplement moins fidèle : on continue.
      console.error('Lecture du plan échouée, rendu 3D non ancré:', err);
    }

    setPlanProgress(null);
    setVariants(Array.from({ length: VARIANT_COUNT }, () => ({ status: 'pending' })));

    const fullPrompt = render3dPrompt(roomsClause, outdoorClause, styleClause, refClause, details);

    const runOne = async (idx) => {
      // Variantes 3D : on fait varier le rendu, jamais la géométrie.
      const angles = [
        '',
        ' Camera: axonometric view from a slightly higher angle, warm afternoon sunlight.',
        ' Camera: axonometric view rotated slightly, bright midday light with soft shadows.',
        ' Camera: axonometric view, golden-hour lighting with long soft shadows.',
      ];
      try {
        const res = await fetch('/api/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: fullPrompt + (angles[idx] || ''),
            mimeType, imageData,
            referenceImages: referenceImagesPayload,
            guardrails: 'plan3d',
            userApiKey: userApiKey || undefined
          })
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result.error || 'Erreur inconnue');
        if (!result.imageData) throw new Error("L'IA n'a pas retourné d'image.");
        if (result.model) setUsedModel(result.model);
        const img = `data:${result.mimeType || 'image/png'};base64,${result.imageData}`;
        setVariants(v => { if (!v) return v; const n = [...v]; n[idx] = { status: 'done', image: img }; return n; });
        return { idx, image: img };
      } catch (err) {
        console.error(`Erreur variante 3D ${idx}:`, err);
        setVariants(v => { if (!v) return v; const n = [...v]; n[idx] = { status: 'error', error: err.message }; return n; });
        return null;
      }
    };

    // Lots de 2 pour éviter rate limit Vertex AI (us-central1 = 2 req/s typiques).
    const results = [];
    for (let i = 0; i < VARIANT_COUNT; i += 2) {
      const batch = [];
      for (let j = i; j < Math.min(i + 2, VARIANT_COUNT); j++) batch.push(runOne(j));
      const r = await Promise.all(batch);
      results.push(...r);
    }
    const okOnes = results.filter(Boolean);
    if (okOnes.length === 0) throw new Error("Aucun rendu 3D n'a pu être généré.");

    setGeneratedImage(okOnes[0].image);
    setSelectedVariantIdx(okOnes[0].idx);

    if (user && !user.isAnonymous) {
      try {
        await addDoc(collection(db, 'artifacts', appId, 'users', user.uid, 'designs'), {
          before: originalPreview,
          after: okOnes[0].image,
          prompt: prompt || "Plan 2D → rendu 3D",
          mode: 'floorplan',
          objective: 'render3d',
          styleId: styleId || null,
          createdAt: serverTimestamp()
        });
      } catch (fireErr) {
        console.error("Erreur sauvegarde Firestore:", fireErr);
      }
    }
  };

  const generateTransformation = async () => {
    if (!selectedFile || !originalPreview || !user) {
      setError("Veuillez importer une image avant de générer.");
      return;
    }

    if (!effectiveApiKey) {
      setError("Clé API Gemini manquante. Cliquez sur l'icône clé 🔑 pour saisir votre clé Google AI Studio.");
      return;
    }

    if (objective === 'implant' && referenceImages.length === 0) {
      setError("Veuillez importer au moins une photo du bâtiment à implanter (étape 2) avant de générer.");
      return;
    }

    // Plan 2D + aménager/rénover : pipeline pièce par pièce (pas de variantes — 1 appel
    // par pièce, x4 variantes exploserait le quota).
    // Plan 2D + vue 3D : chemin dédié, sans les garde-fous photo (qui interdiraient
    // justement le changement de point de vue).
    if (mode === 'floorplan' && (objective === 'furnish' || objective === 'renovate' || objective === 'render3d' || objective === 'build-from-plan')) {
      setIsGenerating(true);
      setError(null);
      setGeneratedImage(null);
      setVariants(null);
      setSelectedVariantIdx(0);
      try {
        // "Construire (3D)" en Plan 2D = même chemin que Vue 3D (garde-fous plan3d,
        // pas les garde-fous photo qui verrouilleraient la vue du dessus).
        if (objective === 'render3d' || objective === 'build-from-plan') await runRender3d();
        else await runFloorplanPipeline();
      } catch (err) {
        console.error("Erreur plan 2D:", err);
        setError(`Erreur : ${err.message}`);
      } finally {
        setPlanProgress(null);
        setIsGenerating(false);
      }
      return;
    }

    setIsGenerating(true);
    setError(null);
    setGeneratedImage(null);
    setVariants(Array.from({ length: VARIANT_COUNT }, () => ({ status: 'pending' })));
    setSelectedVariantIdx(0);

    let defaultDetail = "";
    if (!prompt.trim()) {
      if (objective === 'declutter') defaultDetail = "Completely empty and clean room, no furniture, minimalistic white space.";
      else if (objective === 'furnish') defaultDetail = "Modern, elegant and cozy professional furniture staging.";
      else if (objective === 'renovate') defaultDetail = "Modern renovation with high-end materials.";
      else if (objective === 'build') defaultDetail = "Architectural building extension with modern glass and concrete.";
      else if (objective === 'implant') defaultDetail = "Natural, realistic on-site integration of the building onto the plot, matching perspective, scale and lighting.";
    }

    let objectiveInstruction = "";
    switch(objective) {
      case 'declutter':
        objectiveInstruction = hasDrawing
          ? "LOCAL CLEANUP TASK: Remove ALL furniture, objects, clutter and decorations found STRICTLY INSIDE the red hand-drawn zone on the annotated image. Replace them with neutral empty floor, wall or counter surface that matches the existing surrounding materials, lighting and perspective, as if nothing had ever been there. Everything OUTSIDE the red zone must stay pixel-identical to IMAGE 1."
          : "CLEANING AND DECLUTTERING TASK: Remove all existing furniture, boxes, trash, and non-essential objects. Make the space look perfectly clean and empty.";
        break;
      case 'furnish':
        objectiveInstruction = "VIRTUAL STAGING TASK: Add stylish, modern furniture to the empty areas. Create a professional and welcoming layout, without modifying the existing room structure.";
        break;
      case 'build':
        objectiveInstruction = "CONSTRUCTION TASK: Modify or replace the structure of the existing buildings. Add new architectural elements based on the original structure.";
        break;
      case 'implant':
        objectiveInstruction = "SITE PLACEMENT TASK: Insert the exact building(s)/structure(s) shown in the reference photo(s) onto the land or terrain shown in IMAGE 1. Preserve their architecture, proportions and materials exactly as shown in the reference photos — do not redesign them. Adjust only perspective, scale, lighting and shadows so each structure blends naturally and realistically onto the terrain, as if photographed on site.";
        break;
      default:
        objectiveInstruction = "RENOVATION TASK: Update materials and style while keeping the existing structure. Replace floors, paint walls, update light fixtures.";
    }

    // Plan 2D : un plan n'est pas une photo — le dire évite que le modèle le réinterprète.
    // (Mode Plan 2D + Vider passe ici ; Aménager/Rénover partent dans le pipeline dédié.)
    if (mode === 'floorplan') {
      objectiveInstruction = "2D FLOOR PLAN TASK: This is a top-down 2D architectural floor plan. Remove any furniture symbols and leave each room empty. Keep the top-down orthographic view.";
    }

    // Verrou structurel pour aménager/rénover (pas pour vider ni construire/implanter).
    const lockClause = (objective === 'furnish' || objective === 'renovate') ? STRUCTURE_LOCK : "";

    const contextPrefix = mode === 'floorplan'
      ? "Top-down 2D architectural floor plan (blueprint) with labeled rooms, viewed strictly from above"
      : mode === 'interior' ? "Interior room photo" : "Exterior landscape and architecture photo";
    const finalDetails = prompt.trim() || defaultDetail;
    const selectedStyle = (STYLES_BY_OBJECTIVE[objective] || []).find(s => s.id === styleId);
    const styleClause = selectedStyle ? ` Style: ${selectedStyle.label} — ${selectedStyle.desc}.` : "";
    const roomChips = detectedRoom ? (ROOM_SPECIFIC_CHIPS[detectedRoom] || []) : [];
    const availableChips = [...flattenChips(objective), ...roomChips];
    const activeChips = availableChips.filter(c => refineChips.includes(c.id));
    const chipsClause = activeChips.length > 0
      ? ` Must include: ${activeChips.map(c => c.prompt).join('; ')}.`
      : "";

    // Atelier Mobilier : si un meuble sur mesure est demandé, on construit
    // une clause très directive qui cible la zone dessinée en rouge
    // (ou décrit la zone textuellement si pas de dessin).
    const roomKey = detectedRoom || 'autre';
    const furnitureTemplate = customFurnitureType
      ? (CUSTOM_FURNITURE_BY_ROOM[roomKey] || CUSTOM_FURNITURE_BY_ROOM.autre).find(f => f.id === customFurnitureType)
      : null;
    let customFurnitureClause = "";
    if (furnitureTemplate && objective === 'furnish') {
      const fnParts = FURNITURE_FUNCTIONS.filter(f => furnitureFunctions.includes(f.id)).map(f => f.prompt);
      const cstParts = FURNITURE_CONSTRAINTS.filter(c => furnitureConstraints.includes(c.id)).map(c => c.prompt);
      const specPart = furnitureCustomSpec.trim() ? ` Additional spec from the client: "${furnitureCustomSpec.trim()}".` : '';
      const target = hasDrawing
        ? "exactly inside the red hand-drawn zone on the annotated image"
        : "in the most logical empty location in the scene";
      const preClean = (preCleanZone && hasDrawing) ? ' CRITICAL PRE-STEP — DEMOLITION: Every existing cabinet, panel, drawer, appliance, shelf, dish, basket and object currently visible INSIDE the red zone must be completely DELETED and REMOVED from the image. Treat the red zone as an empty rectangular alcove carved into the structure, with bare clean surfaces (floor, back wall, side walls, underside of the countertop above) matching the surrounding materials. Do NOT keep any pre-existing furniture inside the zone. THEN, on this empty clean alcove, build the new furniture described below.' : '';
      const dimPart = zoneDimensions.trim() ? ` The red zone measures approximately ${zoneDimensions.trim()} — scale the new furniture to exactly fit these real-world dimensions.` : '';
      customFurnitureClause = ` CUSTOM FURNITURE WORKSHOP (highest priority): Design and insert ${furnitureTemplate.prompt} ${target}.${preClean}${dimPart} ${fnParts.length ? 'Integrated features: ' + fnParts.join(', ') + '.' : ''} ${cstParts.length ? 'Form and layout constraints: ' + cstParts.join('; ') + '.' : ''}${specPart} The furniture must look photorealistic, built-in, perfectly scaled to the real dimensions visible in the photo, and must RESPECT every existing element outside the zone (walls, windows, appliances, people seating, circulation).`;
    }

    const imageData = originalPreview.split(',')[1];
    const mimeType = selectedFile.type;
    const referenceImagesPayload = referenceImages.map(r => ({
      data: r.preview.split(',')[1],
      mimeType: r.file.type
    }));
    const refClause = referenceImagesPayload.length > 0
      ? (objective === 'implant'
          ? " Additional reference photo(s) show the exact building(s)/structure(s) to insert onto the terrain in IMAGE 1: reproduce their architecture, proportions and materials precisely without redesigning them, only adapting perspective, scale, lighting and shadows so they blend naturally and realistically onto the terrain, as if photographed on site."
          : " Additional reference photo(s) are provided: draw inspiration from their mood, materials, furniture style and color palette, applying them to IMAGE 1 without copying their structure or objects.")
      : "";

    // Zone cible dessinée à la main : on envoie une copie annotée de la photo
    // et on restreint la transformation à l'intérieur du tracé rouge.
    let zoneImagePayload = null;
    if (hasDrawing && zoneDrawRef.current && !zoneDrawRef.current.isEmpty()) {
      try {
        const annotated = await zoneDrawRef.current.exportComposite();
        if (annotated) zoneImagePayload = { data: annotated.split(',')[1], mimeType: 'image/jpeg' };
      } catch (zoneErr) {
        console.error("Erreur export zone dessinée:", zoneErr);
      }
    }
    const zoneClause = zoneImagePayload
      ? " A TARGET ZONE has been hand-drawn in red on the annotated copy of the source photo: apply the requested modification ONLY inside that red zone. Everything outside the zone must remain strictly identical to IMAGE 1. Never reproduce the red strokes or markings in the output."
      : "";

    const isFloorplan = mode === 'floorplan';

    const runVariant = async (idx) => {
      // Plan 2D : pas de hints déco (varier = risque de dériver la structure du plan).
      const hint = isFloorplan ? '' : (VARIANT_HINTS[idx] || '');
      const preservation = " STRICT PRESERVATION: Keep the exact same framing, angle, zoom and aspect ratio as IMAGE 1 and show the FULL original scene — never crop, zoom in or make the terrain and its surroundings (neighbouring houses, vegetation, roads, sky) disappear. Change ONLY what is requested; do not invent or add anything that was not asked for (no extra garage, floor, extension, pool or building).";
      const renderClause = isFloorplan
        ? " Rendering: clean flat 2D top-down floor-plan style, orthographic, crisp lines."
        : " Photography: Professional architectural style, 8k, sharp focus.";
      const fullPrompt = `${objectiveInstruction}. Context: ${contextPrefix}.${styleClause}${refClause}${zoneClause} Design details: ${finalDetails}.${chipsClause}${customFurnitureClause}${hint}${lockClause}${preservation}${renderClause} Output: ONLY the transformed image, without text.`;
      try {
        const res = await fetch('/api/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: fullPrompt, mimeType, imageData, referenceImages: referenceImagesPayload, zoneImage: zoneImagePayload || undefined, userApiKey: userApiKey || undefined })
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result.error || 'Erreur inconnue');
        if (!result.imageData) throw new Error("L'IA n'a pas retourné d'image.");
        if (result.model) setUsedModel(result.model);
        const img = `data:${result.mimeType || 'image/png'};base64,${result.imageData}`;
        setVariants(v => {
          if (!v) return v;
          const next = [...v];
          next[idx] = { status: 'done', image: img };
          return next;
        });
        return { idx, image: img };
      } catch (err) {
        console.error(`Erreur variante ${idx}:`, err);
        setVariants(v => {
          if (!v) return v;
          const next = [...v];
          next[idx] = { status: 'error', error: err.message };
          return next;
        });
        return null;
      }
    };

    try {
      // Vertex AI en us-central1 a souvent 2 req/s sur Nano Banana Pro.
      // 4 appels simultanés font échouer 2 variantes (429 rate limit). On
      // garde la parallélisation mais par lots de 2 pour laisser le quota
      // se libérer entre les batchs.
      // Mode séquentiel : 1 variante à la fois, 3s de pause entre chaque.
      // Plus lent (~30s total) mais zéro 429/503 même sur quota projet bas.
      const results = [];
      for (let i = 0; i < VARIANT_COUNT; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, 3000));
        const r = await runVariant(i);
        results.push(r);
      }
      const successes = results.filter(Boolean);

      if (successes.length === 0) {
        // On remonte la vraie cause renvoyée par Gemini plutôt qu'un message générique,
        // sinon l'utilisateur ne sait pas s'il s'agit de quota, clé expirée, image
        // refusée pour contenu, modèle indisponible, etc.
        setVariants(v => {
          const firstErr = v?.find(x => x?.status === 'error')?.error;
          const detail = firstErr ? `Détail : ${firstErr}` : "Vérifiez votre clé API ou réessayez.";
          setError(`Aucune variante n'a pu être générée. ${detail}`);
          return v;
        });
        return;
      }

      const first = successes[0];
      setGeneratedImage(first.image);
      setSelectedVariantIdx(first.idx);

      if (user && !user.isAnonymous) {
        try {
          await addDoc(collection(db, 'artifacts', appId, 'users', user.uid, 'designs'), {
            before: originalPreview,
            after: first.image,
            prompt: prompt || "Auto-généré",
            mode,
            objective,
            styleId: styleId || null,
            createdAt: serverTimestamp()
          });
        } catch (fireErr) {
          console.error("Erreur sauvegarde Firestore:", fireErr);
        }
      } else {
        setError("Variantes générées ! Connectez-vous via Google pour sauvegarder dans votre historique.");
      }
    } finally {
      setIsGenerating(false);
    }
  };

  const selectVariant = (idx) => {
    if (!variants || !variants[idx] || variants[idx].status !== 'done') return;
    setSelectedVariantIdx(idx);
    setGeneratedImage(variants[idx].image);
  };

  const downloadFile = () => {
    if (!generatedImage) return;
    const fileName = `rendu-${objective}-${Date.now()}.jpg`;
    const link = document.createElement('a');
    link.href = generatedImage;
    link.download = fileName;
    link.click();
  };

  // `modes` restreint une action aux modes où elle a un sens : proposer "Implanter" sur
  // un plan 2D ou "Vue 3D" sur une photo n'aboutit qu'à des consignes contradictoires.
  const ALL_OBJECTIVES = [
    { id: 'declutter', label: 'Nettoyer / Vider', icon: <Eraser className="w-3 h-3" />, desc: 'Supprime les objets' },
    { id: 'furnish', label: 'Aménager', icon: <Layout className="w-3 h-3" />, desc: 'Ajoute des meubles' },
    { id: 'renovate', label: 'Rénover', icon: <Brush className="w-3 h-3" />, desc: 'Changer le style' },
    { id: 'build', label: 'Construire', icon: <Hammer className="w-3 h-3" />, desc: 'Nouveau bâtiment', modes: ['interior', 'exterior'] },
    { id: 'implant', label: 'Implanter', icon: <MapPin className="w-3 h-3" />, desc: 'Poser un bâtiment sur un terrain', modes: ['interior', 'exterior'] },
    { id: 'render3d', label: 'Vue 3D', icon: <Boxes className="w-3 h-3" />, desc: 'Plan 2D → maison en volume', modes: ['floorplan'] },
    // "Construire" en mode Plan 2D est en fait une Vue 3D construite depuis le plan.
    // On l'expose comme raccourci et on le redirige vers le chemin plan3d.
    { id: 'build-from-plan', label: 'Construire (3D)', icon: <Hammer className="w-3 h-3" />, desc: 'Bâtir en 3D depuis le plan', modes: ['floorplan'] },
  ];
  const objectiveOptions = ALL_OBJECTIVES.filter(o => !o.modes || o.modes.includes(mode));

  // Si l'action courante n'existe pas dans le nouveau mode, on retombe sur une action valide.
  useEffect(() => {
    if (!objectiveOptions.some(o => o.id === objective)) {
      setObjective(mode === 'floorplan' ? 'furnish' : 'declutter');
      setStyleId(null);
      setRefineChips([]);
      setDetectedRoom(null);
    }
  }, [mode]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-800 font-sans pb-20">
      <div className="max-w-7xl mx-auto px-4 md:px-8 pt-6 space-y-6">

        <header className="flex flex-col md:flex-row items-center justify-between gap-6 bg-white p-5 rounded-[2.5rem] shadow-sm border border-slate-100">
          <div className="flex items-center gap-4">
            <div className="p-3 bg-indigo-600 rounded-2xl shadow-lg shadow-indigo-200">
              <Home className="w-6 h-6 text-white" />
            </div>
            <div>
              <h1 className="text-2xl font-black text-slate-900 leading-tight tracking-tight">
                HomeStaging <span className="text-indigo-600 italic">PRO</span>
              </h1>
              <div className="flex flex-col gap-0.5">
                <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest flex items-center gap-1">
                  <Lock className="w-3 h-3 text-green-500" /> Session Privée Gemini
                  <span className="text-[8px] font-semibold text-slate-300 normal-case tracking-normal whitespace-nowrap">
                    v{__APP_VERSION__} — MAJ {__APP_UPDATED__}
                  </span>
                </p>
                <p className="text-[9px] font-black text-slate-500 uppercase tracking-tighter">
                  OPTIMMO DOM — 483 Av. Victor Coridun, 97200 Fort-de-France — 0696 93 80 99
                </p>
              </div>
            </div>
          </div>

          <div className="flex bg-slate-100 p-1 rounded-2xl border border-slate-200">
            <button
              onClick={() => setMode('interior')}
              className={`flex items-center gap-2 px-5 py-2 rounded-xl text-xs font-black transition-all ${mode === 'interior' ? 'bg-white shadow-sm text-indigo-600' : 'text-slate-400'}`}
            >
              <Sofa className="w-4 h-4" /> Intérieur
            </button>
            <button
              onClick={() => setMode('exterior')}
              className={`flex items-center gap-2 px-5 py-2 rounded-xl text-xs font-black transition-all ${mode === 'exterior' ? 'bg-white shadow-sm text-indigo-600' : 'text-slate-400'}`}
            >
              <TreePine className="w-4 h-4" /> Extérieur
            </button>
            <button
              onClick={() => setMode('floorplan')}
              className={`flex items-center gap-2 px-5 py-2 rounded-xl text-xs font-black transition-all ${mode === 'floorplan' ? 'bg-white shadow-sm text-indigo-600' : 'text-slate-400'}`}
            >
              <Map className="w-4 h-4" /> Plan 2D
            </button>
          </div>

          <div className="flex items-center gap-4">
            <button
              onClick={resetAll}
              className="flex items-center gap-2 text-[10px] font-bold text-slate-500 hover:text-indigo-600 px-4 py-2 rounded-xl transition-colors"
            >
              <RefreshCcw className="w-4 h-4" /> Reset
            </button>
            <button
              onClick={openKeyModal}
              title="Configurer la clé API Gemini"
              className={`flex items-center gap-1.5 text-[10px] font-bold px-3 py-2 rounded-xl transition-colors border ${
                userApiKey
                  ? 'border-green-200 bg-green-50 text-green-700 hover:bg-green-100'
                  : 'border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5" />
              {userApiKey ? 'Clé active' : 'Clé API'}
            </button>
            <a
              href="https://aistudio.google.com/usage"
              target="_blank"
              rel="noopener noreferrer"
              title="Voir mon coût réel sur Google AI Studio"
              className="flex items-center gap-1.5 text-[10px] font-bold px-3 py-2 rounded-xl transition-colors border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100"
            >
              <BarChart3 className="w-3.5 h-3.5" />
              Coût AI Studio
            </a>
            <button
              onClick={facturer}
              title="Établir une facture (service de facturation OPTIMMO) — visuels du jour pré-remplis"
              className="flex items-center gap-1.5 text-[10px] font-bold px-3 py-2 rounded-xl transition-colors border border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
            >
              <Receipt className="w-3.5 h-3.5" />
              Facturer
            </button>
            {user && !user.isAnonymous ? (
              <div className="flex items-center gap-3 bg-slate-50 p-1.5 pr-4 rounded-2xl border border-slate-100">
                {user.photoURL ? (
                  <img src={user.photoURL} className="w-9 h-9 rounded-xl border-2 border-white shadow-sm" alt="Profil" />
                ) : (
                  <div className="w-9 h-9 bg-indigo-100 rounded-xl flex items-center justify-center text-indigo-600 font-bold text-xs">
                    {user.displayName?.charAt(0) || 'U'}
                  </div>
                )}
                <p className="text-[10px] font-black text-slate-700 hidden sm:block">{user.displayName}</p>
                <button onClick={handleLogout} className="p-1 text-slate-300 hover:text-red-500 transition-colors">
                  <LogOut className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <button
                onClick={handleLogin}
                className="flex items-center gap-2 bg-slate-900 text-white px-5 py-2.5 rounded-2xl text-xs font-bold hover:bg-black transition-all shadow-lg"
              >
                <img src="https://www.gstatic.com/firebasejs/ui/2.0.0/images/pwaa2/google.svg" className="w-4 h-4" alt="Google" />
                Se connecter
              </button>
            )}
          </div>
        </header>

        {factureMsg && (
          <div className="bg-emerald-50 border border-emerald-100 text-emerald-700 p-4 rounded-2xl flex items-center gap-3 text-xs font-bold">
            <CheckCircle2 className="w-5 h-5 flex-shrink-0" /> {factureMsg}
          </div>
        )}

        {error && (
          <div className="bg-red-50 border border-red-100 text-red-600 p-4 rounded-2xl flex items-center gap-3 text-xs font-bold">
            <AlertCircle className="w-5 h-5 flex-shrink-0" /> {error}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-8 grid grid-cols-1 md:grid-cols-2 gap-6">

            <section className="bg-white rounded-[2rem] p-6 shadow-sm border border-slate-100 space-y-6">
              <div className="flex justify-between items-center">
                <h3 className="text-[10px] font-black uppercase text-slate-400 tracking-widest">1. Photo à traiter</h3>
                {originalPreview && (
                  <div className="flex items-center gap-3">
                    <button
                      onClick={() => { setDrawMode(v => !v); setDrawTool('brush'); }}
                      className={`flex items-center gap-1 text-[9px] font-bold uppercase tracking-tighter transition-colors ${
                        drawMode ? 'text-indigo-600' : hasDrawing ? 'text-red-500 hover:text-red-600' : 'text-slate-400 hover:text-indigo-600'
                      }`}
                    >
                      <Pencil className="w-3 h-3" />
                      {drawMode ? 'Terminer' : hasDrawing ? 'Modifier la zone' : 'Dessiner la zone'}
                    </button>
                    <button onClick={resetAll} className="text-[9px] font-bold text-red-400 hover:text-red-600 uppercase tracking-tighter transition-colors">
                      Supprimer
                    </button>
                  </div>
                )}
              </div>

              <div>
                {drawMode && originalPreview && (
                  <div className="flex items-center justify-center gap-1 mb-2 bg-slate-100 border border-slate-200 rounded-xl p-1.5">
                    <button
                      onClick={() => setDrawTool('brush')}
                      title="Stylet"
                      className={`p-1.5 rounded-lg transition-colors ${drawTool === 'brush' ? 'bg-red-500 text-white' : 'text-slate-500 hover:text-slate-900'}`}
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => setDrawTool('eraser')}
                      title="Gomme"
                      className={`p-1.5 rounded-lg transition-colors ${drawTool === 'eraser' ? 'bg-slate-900 text-white' : 'text-slate-500 hover:text-slate-900'}`}
                    >
                      <Eraser className="w-3.5 h-3.5" />
                    </button>
                    <div className="w-px h-4 bg-slate-300 mx-1" />
                    {[
                      { px: 3, dot: 'w-[4px] h-[4px]', label: 'Trait fin' },
                      { px: 8, dot: 'w-[7px] h-[7px]', label: 'Trait moyen' },
                      { px: 16, dot: 'w-[11px] h-[11px]', label: 'Trait épais' },
                    ].map(s => (
                      <button
                        key={s.px}
                        onClick={() => setBrushSize(s.px)}
                        title={s.label}
                        className={`w-7 h-7 rounded-lg flex items-center justify-center transition-colors ${
                          brushSize === s.px ? 'bg-indigo-600 text-white' : 'text-slate-500 hover:text-slate-900'
                        }`}
                      >
                        <span className={`${s.dot} rounded-full bg-current`} />
                      </button>
                    ))}
                    <div className="w-px h-4 bg-slate-300 mx-1" />
                    <button
                      onClick={() => zoneDrawRef.current?.undo()}
                      title="Annuler le dernier trait"
                      className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 transition-colors"
                    >
                      <Undo2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => zoneDrawRef.current?.clear()}
                      title="Tout effacer"
                      className="p-1.5 rounded-lg text-slate-500 hover:text-red-500 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                    <div className="w-px h-4 bg-slate-300 mx-1" />
                    <button
                      onClick={() => setDrawMode(false)}
                      title="Terminer le dessin"
                      className="p-1.5 rounded-lg text-green-600 hover:bg-green-50 transition-colors"
                    >
                      <Check className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
                <div
                  onClick={() => { if (!drawMode && !originalPreview) fileInputRef.current?.click(); }}
                  className={`relative aspect-video rounded-3xl border-2 overflow-hidden transition-all bg-slate-50 group ${
                    drawMode
                      ? 'border-indigo-400'
                      : originalPreview
                        ? 'border-slate-200'
                        : 'border-dashed border-slate-200 cursor-pointer hover:border-indigo-400'
                  }`}
                >
                  {/* Deux inputs distincts : accept sans capture -> galerie/finder,
                      capture="environment" -> caméra arrière du téléphone (ignoré sur desktop). */}
                  <input type="file" ref={fileInputRef} onChange={handleFileChange} className="hidden" accept="image/*" />
                  <input type="file" ref={cameraInputRef} onChange={handleFileChange} className="hidden" accept="image/*" capture="environment" />
                  {isConverting ? (
                    <div className="absolute inset-0 flex flex-col items-center justify-center bg-white/80">
                      <Loader2 className="w-8 h-8 text-indigo-500 animate-spin mb-2" />
                      <p className="text-[10px] font-bold uppercase">Traitement...</p>
                    </div>
                  ) : originalPreview ? (
                    <>
                      <img
                        src={originalPreview}
                        className={`w-full h-full ${drawMode || hasDrawing ? 'object-contain' : 'object-cover'}`}
                        alt="Original"
                      />
                      <ZoneDraw
                        ref={zoneDrawRef}
                        src={originalPreview}
                        active={drawMode}
                        tool={drawTool}
                        brushSize={brushSize}
                        onChange={setHasDrawing}
                      />
                    </>
                  ) : (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-slate-400 px-6">
                      <div className="flex gap-2 w-full">
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); openCamera(); }}
                          className="flex-1 flex flex-col items-center justify-center gap-1 py-3 rounded-2xl bg-white border border-slate-200 hover:border-indigo-400 hover:text-indigo-600 transition-all"
                        >
                          <Camera className="w-6 h-6" />
                          <span className="text-[10px] font-black uppercase tracking-tighter">Prendre une photo</span>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); fileInputRef.current?.click(); }}
                          className="flex-1 flex flex-col items-center justify-center gap-1 py-3 rounded-2xl bg-white border border-slate-200 hover:border-indigo-400 hover:text-indigo-600 transition-all"
                        >
                          <Upload className="w-6 h-6" />
                          <span className="text-[10px] font-black uppercase tracking-tighter">Importer un fichier</span>
                        </button>
                      </div>
                      <p className="text-[10px] text-slate-300">JPG, PNG, HEIC — depuis la galerie, Drive, Dropbox, pCloud…</p>
                    </div>
                  )}
                </div>
                {drawMode && (
                  <p className="text-[9px] text-indigo-500 font-bold mt-2">
                    ✏️ Entourez ou surlignez la zone à modifier — au stylet, au doigt ou à la souris.
                  </p>
                )}
                {!drawMode && hasDrawing && (
                  <p className="text-[9px] text-red-500 font-bold mt-2">
                    🎯 Zone cible définie — l'IA appliquera la transformation uniquement dans la zone rouge.
                  </p>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between mb-3">
                  <h3 className="text-[10px] font-black uppercase text-slate-400 tracking-widest">
                    {objective === 'implant' ? '2. Bâtiment(s) à implanter' : "2. Modèle(s) d'inspiration (Optionnel)"}
                  </h3>
                  <div className="flex items-center gap-2">
                    <span className="text-[9px] font-bold text-slate-300">{referenceImages.length}/{MAX_REFERENCE_IMAGES}</span>
                    {referenceImages.length > 0 && (
                      <button onClick={() => setReferenceImages([])} className="text-[9px] font-bold text-red-400 hover:text-red-600 uppercase tracking-tighter transition-colors">
                        Tout retirer
                      </button>
                    )}
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {referenceImages.map(ref => (
                    <div key={ref.id} className="relative h-20 rounded-2xl overflow-hidden border border-slate-100 group">
                      <img src={ref.preview} className="w-full h-full object-cover" alt="Référence" />
                      <button
                        onClick={() => removeReferenceImage(ref.id)}
                        className="absolute top-1 right-1 p-1 bg-black/60 rounded-lg text-white opacity-0 group-hover:opacity-100 transition-opacity"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                  {referenceImages.length < MAX_REFERENCE_IMAGES && (
                    <div
                      onClick={() => refInputRef.current?.click()}
                      className="relative h-20 rounded-2xl border-2 border-dashed border-slate-200 overflow-hidden cursor-pointer hover:border-indigo-400 transition-all bg-slate-50 group flex items-center justify-center"
                    >
                      <input type="file" ref={refInputRef} onChange={handleReferenceChange} className="hidden" accept="image/*" />
                      {isConvertingRef ? (
                        <Loader2 className="w-4 h-4 text-indigo-500 animate-spin" />
                      ) : (
                        <div className="flex flex-col items-center text-slate-400 group-hover:text-indigo-500">
                          <ImageIcon className="w-4 h-4 mb-1" />
                          <p className="text-[8px] font-bold uppercase">Ajouter</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
                <p className="text-[9px] text-slate-300 mt-2">
                  {objective === 'implant'
                    ? "Importez la ou les photos du bâtiment (façade, plan) à positionner naturellement sur le terrain de la photo 1."
                    : "L'IA s'inspire de leur style, ambiance et couleurs, sans copier leur structure."}
                </p>
              </div>

              <div>
                <h3 className="text-[10px] font-black uppercase text-slate-400 tracking-widest mb-3">3. Action souhaitée</h3>
                <div className="grid grid-cols-2 gap-2">
                  {objectiveOptions.map(opt => (
                    <button
                      key={opt.id}
                      onClick={() => handleObjectiveChange(opt.id)}
                      className={`flex flex-col items-start p-3 rounded-2xl border transition-all text-left ${
                        objective === opt.id
                          ? 'bg-indigo-50 border-indigo-200 ring-1 ring-indigo-200'
                          : 'bg-slate-50 border-slate-100 hover:border-slate-200'
                      }`}
                    >
                      <div className="flex items-center gap-2 mb-1">
                        <span className={objective === opt.id ? 'text-indigo-600' : 'text-slate-400'}>{opt.icon}</span>
                        <span className={`text-[10px] font-bold uppercase ${objective === opt.id ? 'text-indigo-700' : 'text-slate-500'}`}>
                          {opt.label}
                        </span>
                      </div>
                      <span className="text-[9px] text-slate-400 leading-tight">{opt.desc}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-3">
                  <h3 className="text-[10px] font-black uppercase text-slate-400 tracking-widest">4. Style (Optionnel)</h3>
                  {styleId && (
                    <button
                      onClick={() => setStyleId(null)}
                      className="text-[9px] font-bold text-slate-400 hover:text-red-500 uppercase tracking-tighter transition-colors"
                    >
                      Effacer
                    </button>
                  )}
                </div>
                <div className="flex gap-2 overflow-x-auto pb-2 -mx-1 px-1 custom-scrollbar">
                  {(STYLES_BY_OBJECTIVE[objective] || []).map(s => (
                    <button
                      key={s.id}
                      onClick={() => setStyleId(s.id === styleId ? null : s.id)}
                      title={s.desc}
                      className={`flex-shrink-0 px-3 py-2 rounded-2xl border transition-all text-[10px] font-bold uppercase tracking-tight whitespace-nowrap ${
                        styleId === s.id
                          ? 'bg-indigo-600 border-indigo-600 text-white shadow-sm'
                          : 'bg-slate-50 border-slate-100 text-slate-500 hover:border-indigo-200 hover:text-indigo-600'
                      }`}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-3">
                <h3 className="text-[10px] font-black uppercase text-slate-400 tracking-widest">5. Précisions (Optionnel)</h3>
                <textarea
                  value={prompt}
                  onChange={e => setPrompt(e.target.value)}
                  className="w-full h-20 p-4 bg-slate-50 border border-slate-100 rounded-2xl text-xs outline-none focus:ring-2 focus:ring-indigo-500/20 resize-none transition-shadow"
                  placeholder={
                    objective === 'declutter'
                      ? (hasDrawing ? "Zone dessinée : seul le contenu de la zone rouge sera nettoyé." : "Laisser vide pour vider entièrement la pièce...")
                      : "Ex: Parquet en chêne, style industriel, tons chauds..."
                  }
                />
                {objective === 'declutter' && mode === 'interior' && originalPreview && (
                  <div className={`flex items-center gap-2 text-[10px] font-bold px-3 py-2 rounded-lg ${hasDrawing ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-sky-50 text-sky-700 border border-sky-200'}`}>
                    <span>{hasDrawing ? '✓' : '💡'}</span>
                    <span>{hasDrawing ? 'Nettoyage local activé — seule la zone rouge sera vidée, le reste reste intact.' : 'Astuce : dessine une zone (bouton « Dessiner la zone ») pour nettoyer uniquement cette partie.'}</span>
                  </div>
                )}
                {mode === 'interior' && originalPreview && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <p className="text-[9px] font-bold uppercase text-slate-400 tracking-wider">Pièce détectée</p>
                      <button
                        type="button"
                        onClick={detectRoomType}
                        disabled={isDetectingRoom}
                        className="text-[10px] font-bold text-indigo-600 hover:text-indigo-700 disabled:opacity-50 flex items-center gap-1"
                      >
                        {isDetectingRoom ? <><Loader2 className="animate-spin w-3 h-3" /> Analyse...</> : (detectedRoom ? 'Relancer l’analyse' : '🔍 Détecter la pièce')}
                      </button>
                    </div>
                    {detectedRoom && detectedRoom !== 'autre' && ROOM_SPECIFIC_CHIPS[detectedRoom] && (
                      <>
                        <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-[10px] font-bold text-emerald-700">
                          <span>✨ {ROOM_LABELS[detectedRoom]}</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {ROOM_SPECIFIC_CHIPS[detectedRoom].map(chip => {
                            const active = refineChips.includes(chip.id);
                            return (
                              <button
                                key={chip.id}
                                type="button"
                                onClick={() => setRefineChips(prev => active ? prev.filter(id => id !== chip.id) : [...prev, chip.id])}
                                className={`px-2.5 py-1 rounded-full border text-[10px] font-bold transition-all ${
                                  active
                                    ? 'bg-emerald-600 border-emerald-600 text-white shadow-sm'
                                    : 'bg-emerald-50 border-emerald-200 text-emerald-700 hover:border-emerald-400'
                                }`}
                              >
                                {active ? '✓ ' : '+ '}{chip.label}
                              </button>
                            );
                          })}
                        </div>
                      </>
                    )}
                    {detectedRoom === 'autre' && (
                      <p className="text-[10px] text-slate-400 italic">Pièce non reconnue — utilise les options rapides ci-dessous.</p>
                    )}
                  </div>
                )}

                {mode === 'interior' && objective === 'furnish' && originalPreview && (() => {
                  const roomKey = detectedRoom || 'autre';
                  const templates = CUSTOM_FURNITURE_BY_ROOM[roomKey] || CUSTOM_FURNITURE_BY_ROOM.autre;
                  const workshopActive = !!customFurnitureType;
                  return (
                    <div className="space-y-2 border border-amber-200 bg-amber-50/40 rounded-2xl p-3">
                      <div className="flex items-center justify-between">
                        <p className="text-[10px] font-black uppercase text-amber-700 tracking-wider flex items-center gap-1.5">
                          🛠️ Meuble sur mesure
                          {workshopActive && <span className="px-1.5 py-0.5 rounded-full bg-amber-600 text-white text-[8px]">ACTIF</span>}
                        </p>
                        <button
                          type="button"
                          onClick={() => setShowFurnitureWorkshop(v => !v)}
                          className="text-[10px] font-bold text-amber-700 hover:text-amber-900"
                        >
                          {showFurnitureWorkshop ? 'Fermer' : (workshopActive ? 'Modifier' : 'Ouvrir l’atelier')}
                        </button>
                      </div>
                      {workshopActive && !showFurnitureWorkshop && (
                        <p className="text-[10px] text-amber-800">
                          {templates.find(t => t.id === customFurnitureType)?.label} · {furnitureFunctions.length} fonction{furnitureFunctions.length > 1 ? 's' : ''} · {furnitureConstraints.length} contrainte{furnitureConstraints.length > 1 ? 's' : ''}
                        </p>
                      )}
                      {showFurnitureWorkshop && (
                        <div className="space-y-3 pt-1">
                          <div>
                            <p className="text-[9px] font-bold uppercase text-slate-500 tracking-wider mb-1.5">1. Type de meuble ({ROOM_LABELS[roomKey] || 'Générique'})</p>
                            <div className="flex flex-wrap gap-1.5">
                              {templates.map(t => {
                                const active = customFurnitureType === t.id;
                                return (
                                  <button
                                    key={t.id}
                                    type="button"
                                    onClick={() => setCustomFurnitureType(active ? null : t.id)}
                                    className={`px-2.5 py-1 rounded-full border text-[10px] font-bold transition-all ${
                                      active
                                        ? 'bg-amber-600 border-amber-600 text-white shadow-sm'
                                        : 'bg-white border-amber-200 text-amber-800 hover:border-amber-400'
                                    }`}
                                  >
                                    {active ? '✓ ' : '+ '}{t.label}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                          {customFurnitureType && (
                            <>
                              <div>
                                <p className="text-[9px] font-bold uppercase text-slate-500 tracking-wider mb-1.5">2. Fonctions à intégrer</p>
                                <div className="flex flex-wrap gap-1.5">
                                  {FURNITURE_FUNCTIONS.map(f => {
                                    const active = furnitureFunctions.includes(f.id);
                                    return (
                                      <button
                                        key={f.id}
                                        type="button"
                                        onClick={() => setFurnitureFunctions(prev => active ? prev.filter(id => id !== f.id) : [...prev, f.id])}
                                        className={`px-2.5 py-1 rounded-full border text-[10px] font-bold transition-all ${
                                          active
                                            ? 'bg-amber-600 border-amber-600 text-white shadow-sm'
                                            : 'bg-white border-slate-200 text-slate-700 hover:border-amber-400'
                                        }`}
                                      >
                                        {active ? '✓ ' : '+ '}{f.label}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                              <div>
                                <p className="text-[9px] font-bold uppercase text-slate-500 tracking-wider mb-1.5">3. Contraintes de forme</p>
                                <div className="flex flex-wrap gap-1.5">
                                  {FURNITURE_CONSTRAINTS.map(c => {
                                    const active = furnitureConstraints.includes(c.id);
                                    return (
                                      <button
                                        key={c.id}
                                        type="button"
                                        onClick={() => setFurnitureConstraints(prev => active ? prev.filter(id => id !== c.id) : [...prev, c.id])}
                                        className={`px-2.5 py-1 rounded-full border text-[10px] font-bold transition-all ${
                                          active
                                            ? 'bg-amber-600 border-amber-600 text-white shadow-sm'
                                            : 'bg-white border-slate-200 text-slate-700 hover:border-amber-400'
                                        }`}
                                      >
                                        {active ? '✓ ' : '+ '}{c.label}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                              <div>
                                <p className="text-[9px] font-bold uppercase text-slate-500 tracking-wider mb-1.5">4. Dimensions réelles de la zone (optionnel)</p>
                                <input
                                  type="text"
                                  value={zoneDimensions}
                                  onChange={e => setZoneDimensions(e.target.value)}
                                  className="w-full p-2.5 bg-white border border-slate-200 rounded-xl text-[11px] outline-none focus:ring-2 focus:ring-amber-500/20"
                                  placeholder="Ex: 2 m de largeur × 2,50 m de longueur × 90 cm de hauteur"
                                />
                                <p className="text-[9px] text-slate-500 mt-1">Aide l'IA à bien dimensionner le meuble.</p>
                              </div>
                              <div>
                                <p className="text-[9px] font-bold uppercase text-slate-500 tracking-wider mb-1.5">5. Précisions libres (optionnel)</p>
                                <textarea
                                  value={furnitureCustomSpec}
                                  onChange={e => setFurnitureCustomSpec(e.target.value)}
                                  className="w-full h-16 p-2.5 bg-white border border-slate-200 rounded-xl text-[11px] outline-none focus:ring-2 focus:ring-amber-500/20 resize-none"
                                  placeholder="Ex: Le congélateur tiroir sort sur la droite de la table, le reste est du rangement fermé..."
                                />
                              </div>
                              <div className={`flex items-center gap-2 text-[10px] font-bold ${hasDrawing ? 'text-emerald-700' : 'text-amber-700'}`}>
                                <span>{hasDrawing ? '✓' : '⚠'}</span>
                                <span>{hasDrawing ? 'Zone cible dessinée — le meuble sera inséré dedans.' : 'Conseil : dessine la zone exacte où placer le meuble (bouton « Dessiner la zone » au-dessus de la photo).'}</span>
                              </div>
                              {hasDrawing && (
                                <label className="flex items-start gap-2 p-2 bg-white rounded-lg border border-amber-300 cursor-pointer hover:bg-amber-50">
                                  <input
                                    type="checkbox"
                                    checked={preCleanZone}
                                    onChange={e => setPreCleanZone(e.target.checked)}
                                    className="mt-0.5 accent-amber-600"
                                  />
                                  <span className="text-[10px] text-slate-700 leading-tight">
                                    <strong>Nettoyer la zone avant d'aménager</strong> — supprime tout ce qui se trouve dans la zone rouge avant d'y insérer le meuble (recommandé si la zone contient déjà des objets qui perturbent la génération).
                                  </span>
                                </label>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}
                {(REFINE_CATEGORIES_BY_OBJECTIVE[objective] || []).length > 0 && (() => {
                  const allChips = flattenChips(objective);
                  const quickIds = QUICK_CHIP_IDS_BY_OBJECTIVE[objective] || [];
                  const quickChips = quickIds.map(id => allChips.find(c => c.id === id)).filter(Boolean);
                  const extraActive = refineChips.filter(id => !quickIds.includes(id)).length;
                  return (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <p className="text-[9px] font-bold uppercase text-slate-400 tracking-wider">Options rapides</p>
                        <button
                          type="button"
                          onClick={() => setShowRefineModal(true)}
                          className="text-[10px] font-bold text-indigo-600 hover:text-indigo-700 flex items-center gap-1"
                        >
                          Plus d'options {extraActive > 0 && <span className="px-1.5 py-0.5 rounded-full bg-indigo-600 text-white text-[8px]">+{extraActive}</span>}
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {quickChips.map(chip => {
                          const active = refineChips.includes(chip.id);
                          return (
                            <button
                              key={chip.id}
                              type="button"
                              onClick={() => setRefineChips(prev => active ? prev.filter(id => id !== chip.id) : [...prev, chip.id])}
                              className={`px-2.5 py-1 rounded-full border text-[10px] font-bold transition-all ${
                                active
                                  ? 'bg-indigo-600 border-indigo-600 text-white shadow-sm'
                                  : 'bg-slate-50 border-slate-200 text-slate-600 hover:border-indigo-300 hover:text-indigo-600'
                              }`}
                            >
                              {active ? '✓ ' : '+ '}{chip.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
                <button
                  onClick={generateTransformation}
                  disabled={isGenerating || !originalPreview || !user}
                  className="w-full py-4 bg-indigo-600 text-white rounded-2xl font-black shadow-lg shadow-indigo-100 flex items-center justify-center gap-3 hover:bg-indigo-700 transition-all disabled:opacity-40 disabled:cursor-not-allowed active:scale-[0.98]"
                >
                  {isGenerating
                    ? <><Loader2 className="animate-spin w-5 h-5" /> Génération en cours...</>
                    : <><Sparkles className="w-5 h-5" /> Générer le rendu ✨</>
                  }
                </button>
              </div>
            </section>

            <section className="bg-white rounded-[2rem] p-6 shadow-sm border border-slate-100 flex flex-col self-start w-full">
              <div className="flex justify-between items-center mb-4">
                <div className="flex items-center gap-2">
                  <h3 className="text-[10px] font-black uppercase text-slate-400 tracking-widest">Résultat IA</h3>
                  {usedModel && (
                    <span
                      title={usedModel}
                      className="px-2 py-0.5 rounded-md bg-amber-50 border border-amber-200 text-[8px] font-black uppercase tracking-tighter text-amber-700"
                    >
                      🍌 {modelLabel(usedModel)}
                    </span>
                  )}
                </div>
                {generatedImage && (
                  <div className="flex items-center gap-2">
                    {originalPreview && (
                      <button
                        onClick={() => setCompareMode(v => !v)}
                        title={compareMode ? "Vue normale" : "Comparer avant/après"}
                        className={`flex items-center gap-2 text-[10px] font-bold px-3 py-1.5 rounded-lg transition-colors border ${
                          compareMode
                            ? 'bg-indigo-600 text-white border-indigo-600'
                            : 'bg-slate-50 text-slate-500 border-slate-100 hover:bg-slate-100'
                        }`}
                      >
                        <SplitSquareHorizontal className="w-3 h-3" /> Comparer
                      </button>
                    )}
                    <button
                      onClick={downloadFile}
                      className="flex items-center gap-2 text-[10px] font-bold text-indigo-600 bg-indigo-50 px-3 py-1.5 rounded-lg hover:bg-indigo-100 transition-colors"
                    >
                      <Download className="w-3 h-3" /> Télécharger
                    </button>
                  </div>
                )}
              </div>
              <div className="w-full aspect-video rounded-3xl bg-slate-50 overflow-hidden border border-slate-100 flex items-center justify-center relative shadow-inner">
                {isGenerating ? (
                  <div className="text-center p-8">
                    <div className="relative inline-block mb-4">
                      <div className="w-16 h-16 border-4 border-indigo-50 border-t-indigo-600 rounded-full animate-spin"></div>
                      <Boxes className="absolute inset-0 m-auto w-6 h-6 text-indigo-600 animate-pulse" />
                    </div>
                    <p className="text-[10px] font-black text-slate-400 tracking-widest uppercase">
                      {planProgress
                        ? planProgress.phase === 'analyse'
                          ? 'Lecture du plan...'
                          : planProgress.phase === 'recomposition'
                            ? 'Recomposition du plan...'
                            : `Aménagement ${planProgress.done}/${planProgress.total} pièces...`
                        : 'Analyse des pixels...'}
                    </p>
                  </div>
                ) : generatedImage ? (
                  compareMode && originalPreview ? (
                    <>
                      <CompareSlider before={originalPreview} after={generatedImage} />
                      <button
                        onClick={() => setLightbox(generatedImage)}
                        title="Plein écran"
                        className="absolute bottom-3 right-3 z-10 p-2 rounded-xl bg-black/60 backdrop-blur-md text-white hover:bg-black/80 transition-colors"
                      >
                        <Maximize2 className="w-4 h-4" />
                      </button>
                    </>
                  ) : (
                    <button
                      onClick={() => setLightbox(generatedImage)}
                      title="Cliquer pour agrandir"
                      className="w-full h-full flex items-center justify-center group/zoom cursor-zoom-in"
                    >
                      <img src={generatedImage} className="max-w-full max-h-full w-auto h-auto object-contain" alt="Rendu IA" />
                      <span className="absolute bottom-3 right-3 p-2 rounded-xl bg-black/60 backdrop-blur-md text-white opacity-0 group-hover/zoom:opacity-100 transition-opacity">
                        <Maximize2 className="w-4 h-4" />
                      </span>
                    </button>
                  )
                ) : (
                  <div className="text-center text-slate-300 p-10">
                    <ImageIcon className="w-16 h-16 mx-auto mb-4 opacity-20" />
                    <p className="text-xs font-bold italic opacity-40">Votre projet s'affichera ici</p>
                  </div>
                )}
              </div>
              {variants && (
                <div className="mt-4">
                  <div className="flex items-center justify-between mb-2">
                    <p className="text-[9px] font-black uppercase text-slate-400 tracking-widest">
                      Variantes ({variants.filter(v => v?.status === 'done').length}/{VARIANT_COUNT})
                    </p>
                  </div>
                  <div className="grid grid-cols-4 gap-2">
                    {variants.map((v, idx) => {
                      const isSelected = idx === selectedVariantIdx && v?.status === 'done';
                      return (
                        <button
                          key={idx}
                          onClick={() => selectVariant(idx)}
                          disabled={v?.status !== 'done'}
                          title={v?.status === 'error' ? v.error : `Variante ${idx + 1}`}
                          className={`relative aspect-square rounded-xl overflow-hidden border-2 transition-all ${
                            isSelected
                              ? 'border-indigo-600 ring-2 ring-indigo-200'
                              : 'border-slate-100 hover:border-indigo-300'
                          } ${v?.status !== 'done' ? 'cursor-not-allowed' : 'cursor-pointer'}`}
                        >
                          {v?.status === 'done' && (
                            <img src={v.image} className="w-full h-full object-cover" alt={`Variante ${idx + 1}`} />
                          )}
                          {v?.status === 'pending' && (
                            <div className="absolute inset-0 flex items-center justify-center bg-slate-50">
                              <Loader2 className="w-4 h-4 text-indigo-500 animate-spin" />
                            </div>
                          )}
                          {v?.status === 'error' && (
                            <div className="absolute inset-0 flex items-center justify-center bg-red-50">
                              <AlertCircle className="w-4 h-4 text-red-400" />
                            </div>
                          )}
                          <span className="absolute bottom-1 left-1 px-1.5 py-0.5 bg-black/60 backdrop-blur-md rounded text-[7px] font-black uppercase text-white tracking-tighter">
                            {idx + 1}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              {generatedImage && (
                <button
                  onClick={resetAll}
                  className="mt-4 w-full py-3 border-2 border-dashed border-slate-100 rounded-2xl text-[10px] font-black uppercase text-slate-400 hover:bg-slate-50 hover:text-indigo-500 hover:border-indigo-100 transition-all flex items-center justify-center gap-2"
                >
                  <PlusCircle className="w-4 h-4" /> Nouveau Projet
                </button>
              )}
            </section>
          </div>

          <div className="lg:col-span-4">
            <section className="bg-white rounded-[2rem] p-6 shadow-sm border border-slate-100 flex flex-col h-full max-h-[750px]">
              <div className="flex items-center justify-between mb-6">
                <h3 className="text-[10px] font-black uppercase text-slate-400 flex items-center gap-2 tracking-widest">
                  <History className="w-4 h-4 text-indigo-500" /> Bibliothèque Privée
                </h3>
                <span className="text-[10px] font-bold text-slate-300 bg-slate-50 px-2 py-0.5 rounded-md">{history.length}</span>
              </div>
              <div className="flex-1 overflow-y-auto space-y-6 pr-2 custom-scrollbar">
                {!user || user.isAnonymous ? (
                  <div className="py-20 text-center px-4">
                    <Lock className="w-10 h-10 text-slate-100 mx-auto mb-4 opacity-30" />
                    <p className="text-[10px] text-slate-400 font-bold uppercase tracking-widest leading-relaxed">
                      Historique réservé<br/>aux membres connectés (Google)
                    </p>
                  </div>
                ) : history.length === 0 ? (
                  <div className="py-20 text-center text-slate-300 text-[10px] italic">
                    Aucun rendu enregistré dans votre historique cloud.
                  </div>
                ) : history.map(item => (
                  <div key={item.id} className="space-y-2">
                    <div
                      onClick={() => {
                        setGeneratedImage(item.after);
                        setOriginalPreview(item.before);
                        setPrompt(item.prompt === "Auto-généré" ? "" : item.prompt);
                        setMode(item.mode || 'interior');
                        setObjective(item.objective || 'declutter');
                        setStyleId(item.styleId || null);
                        setRefineChips([]);
                        setVariants(null);
                        setSelectedVariantIdx(0);
                        setSelectedFile({ type: 'image/jpeg' });
                        setReferenceImages([]);
                        setError(null);
                      }}
                      className="relative rounded-2xl overflow-hidden border border-slate-100 cursor-pointer shadow-sm hover:shadow-lg hover:border-indigo-200 transition-all active:scale-[0.98]"
                    >
                      <img src={item.after} className="w-full aspect-video object-cover" alt="Rendu sauvegardé" />
                      <div className="absolute bottom-2 right-2 flex gap-1">
                        <span className="px-2 py-0.5 bg-black/60 backdrop-blur-md rounded text-[7px] font-black uppercase text-white tracking-tighter">
                          {item.mode === 'interior' ? 'INT' : 'EXT'}
                        </span>
                        <span className="px-2 py-0.5 bg-indigo-600/80 backdrop-blur-md rounded text-[7px] font-black uppercase text-white tracking-tighter">
                          {objectiveOptions.find(o => o.id === item.objective)?.label || item.objective}
                        </span>
                      </div>
                    </div>
                    <p className="text-[9px] text-slate-400 italic line-clamp-2">"{item.prompt}"</p>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </div>
      </div>

      <style>{`
        .custom-scrollbar::-webkit-scrollbar { width: 4px; }
        .custom-scrollbar::-webkit-scrollbar-thumb { background: #E2E8F0; border-radius: 10px; }
        .custom-scrollbar::-webkit-scrollbar-thumb:hover { background: #CBD5E1; }
      `}</style>

      {cameraOpen && (
        <CameraCapture
          onCapture={handleCameraCapture}
          onClose={() => setCameraOpen(false)}
        />
      )}

      {pendingExit && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 backdrop-blur-sm px-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="unsaved-title"
          onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); cancelExit(); } }}
        >
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-sm p-7 space-y-5">
            <div className="flex items-center gap-3">
              <div className="p-2.5 bg-amber-50 rounded-2xl border border-amber-100">
                <AlertCircle className="w-5 h-5 text-amber-600" />
              </div>
              <div>
                <h2 id="unsaved-title" className="text-sm font-black text-slate-900">
                  Quitter le projet en cours ?
                </h2>
                <p className="text-[11px] text-slate-500 leading-relaxed">
                  Votre photo, votre rendu et vos réglages seront perdus.
                </p>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <button
                autoFocus
                onClick={cancelExit}
                className="w-full py-3 bg-indigo-600 text-white rounded-2xl text-xs font-black hover:bg-indigo-700 transition-colors"
              >
                Non, rester dans l'application
              </button>
              <button
                onClick={confirmExit}
                className="w-full py-3 border border-slate-200 text-slate-600 rounded-2xl text-xs font-bold hover:bg-slate-50 transition-colors"
              >
                Oui, abandonner le projet
              </button>
            </div>
          </div>
        </div>
      )}

      {lightbox && (
        <Lightbox
          src={lightbox}
          alt="Aperçu plein écran"
          onClose={() => setLightbox(null)}
          onDownload={lightbox === generatedImage ? downloadFile : undefined}
        />
      )}

      {showRefineModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm px-4" onClick={() => setShowRefineModal(false)}>
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between p-6 border-b border-slate-100">
              <div className="flex items-center gap-3">
                <div className="p-2.5 bg-indigo-50 rounded-2xl">
                  <Sparkles className="w-5 h-5 text-indigo-600" />
                </div>
                <div>
                  <h2 className="text-sm font-black text-slate-900">Affiner l'aménagement</h2>
                  <p className="text-[10px] text-slate-400">Coche toutes les options à inclure dans le rendu</p>
                </div>
              </div>
              <button onClick={() => setShowRefineModal(false)} className="p-2 text-slate-300 hover:text-slate-500 rounded-xl transition-colors">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="overflow-y-auto p-6 space-y-5">
              {(REFINE_CATEGORIES_BY_OBJECTIVE[objective] || []).map(group => (
                <div key={group.cat} className="space-y-2">
                  <h3 className="text-[10px] font-black uppercase text-slate-500 tracking-widest">{group.cat}</h3>
                  <div className="flex flex-wrap gap-1.5">
                    {group.chips.map(chip => {
                      const active = refineChips.includes(chip.id);
                      return (
                        <button
                          key={chip.id}
                          type="button"
                          onClick={() => setRefineChips(prev => active ? prev.filter(id => id !== chip.id) : [...prev, chip.id])}
                          className={`px-3 py-1.5 rounded-full border text-[11px] font-bold transition-all ${
                            active
                              ? 'bg-indigo-600 border-indigo-600 text-white shadow-sm'
                              : 'bg-slate-50 border-slate-200 text-slate-600 hover:border-indigo-300 hover:text-indigo-600'
                          }`}
                        >
                          {active ? '✓ ' : '+ '}{chip.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
            <div className="flex items-center justify-between p-6 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setRefineChips([])}
                className="text-[11px] font-bold text-slate-500 hover:text-slate-700"
              >
                Tout décocher
              </button>
              <div className="flex items-center gap-3">
                <span className="text-[11px] text-slate-500">{refineChips.length} option{refineChips.length > 1 ? 's' : ''} sélectionnée{refineChips.length > 1 ? 's' : ''}</span>
                <button
                  type="button"
                  onClick={() => setShowRefineModal(false)}
                  className="px-5 py-2 bg-indigo-600 text-white rounded-xl text-[11px] font-black hover:bg-indigo-700 transition-colors"
                >
                  Valider
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showKeyModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm px-4" onClick={() => setShowKeyModal(false)}>
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-md p-8 space-y-6" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="p-2.5 bg-indigo-50 rounded-2xl">
                  <KeyRound className="w-5 h-5 text-indigo-600" />
                </div>
                <div>
                  <h2 className="text-sm font-black text-slate-900">Clé API Gemini</h2>
                  <p className="text-[10px] text-slate-400">Google AI Studio — par compte</p>
                </div>
              </div>
              <button onClick={() => setShowKeyModal(false)} className="p-2 text-slate-300 hover:text-slate-500 rounded-xl transition-colors">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="bg-amber-50 border border-amber-100 rounded-2xl p-4 space-y-1">
              <p className="text-[10px] font-black text-amber-700 uppercase tracking-wider">Comment obtenir une clé ?</p>
              <p className="text-[10px] text-amber-600 leading-relaxed">
                1. Allez sur <span className="font-bold">aistudio.google.com</span><br/>
                2. Connectez-vous avec le compte Google souhaité<br/>
                3. Cliquez sur <span className="font-bold">Get API key</span> → <span className="font-bold">Create API key</span><br/>
                4. Copiez et collez la clé ci-dessous
              </p>
            </div>

            <div className="space-y-2">
              <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest">Votre clé API</label>
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <input
                    type={showKey ? "text" : "password"}
                    value={keyInput}
                    onChange={e => { setKeyInput(e.target.value); setKeySaved(false); }}
                    placeholder="AIzaSy..."
                    className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-2xl text-xs font-mono outline-none focus:ring-2 focus:ring-indigo-400/30 focus:border-indigo-300 transition-all pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowKey(v => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                  >
                    {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>
              {userApiKey && (
                <p className="text-[10px] text-slate-400">
                  Clé active : <span className="font-mono font-bold">...{userApiKey.slice(-6)}</span>
                  <button onClick={clearKey} className="ml-2 text-red-400 hover:text-red-600 font-bold underline">Supprimer</button>
                </p>
              )}
            </div>

            <div className="flex gap-3">
              <button
                onClick={() => setShowKeyModal(false)}
                className="flex-1 py-3 border border-slate-200 rounded-2xl text-xs font-bold text-slate-500 hover:bg-slate-50 transition-colors"
              >
                Annuler
              </button>
              <button
                onClick={saveKey}
                disabled={!keyInput.trim()}
                className="flex-1 py-3 bg-indigo-600 text-white rounded-2xl text-xs font-bold hover:bg-indigo-700 transition-colors disabled:opacity-40 flex items-center justify-center gap-2"
              >
                {keySaved ? <><CheckCircle2 className="w-4 h-4" /> Enregistré !</> : 'Enregistrer'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
