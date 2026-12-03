'use strict';
// Дүкен каталогы: 13 тас түрі. «Қар адам» 5, ескі тастар 15, премиум тастар 30 Telegram Stars (XTR).
// Классикалық тас — тегін. Интерактив стикерлер (4-тен) тек сол скинді киген ойыншыға ашық.
const PRICE = 15;
const PREMIUM = 30;
const SNOWMAN = 5;
const SKINS = [
  { id: 'classic',  price: 0,     stickers: [] },
  { id: 'snowman',  price: SNOWMAN, stickers: ['❄️', '🛷', '🎁', '🎆'] },
  { id: 'obsidian', price: PRICE, stickers: ['💣', '✴️', '👻', '⛈️'] },
  { id: 'gold',     price: PRICE, stickers: ['💰', '🔨', '🧲', '🍾'] },
  { id: 'crystal',  price: PRICE, stickers: ['💎', '💘', '🌈', '💠'] },
  { id: 'fire',     price: PRICE, stickers: ['🔥', '☄️', '🌋', '🧨'] },
  { id: 'ice',      price: PRICE, stickers: ['❄️', '⛄', '🧊', '🌨️'] },
  { id: 'neon',     price: PRICE, stickers: ['👾', '🚀', '🛸', '🪐'] },
  { id: 'emerald',  price: PREMIUM, stickers: ['🍀', '🐸', '🌿', '🦎'] },
  { id: 'ruby',     price: PREMIUM, stickers: ['🌹', '🍷', '💋', '❤️'] },
  { id: 'sakura',   price: PREMIUM, stickers: ['🌸', '🎀', '🦋', '🍡'] },
  { id: 'galaxy',   price: PREMIUM, stickers: ['🌌', '⭐', '🌠', '👽'] },
  { id: 'diamond',  price: PREMIUM, stickers: ['👑', '✨', '🥂', '💍'] }
];
const byId = {};
SKINS.forEach(s => { byId[s.id] = s; });

// Орындар үшін ұпай (ойыншы санына қарай). Тек кездейсоқ ойында беріледі.
const PTS = { 2: [10, 5], 3: [15, 10, 0], 4: [15, 10, 5, 0] };

module.exports = { PRICE, PREMIUM, SKINS, byId, PTS };
