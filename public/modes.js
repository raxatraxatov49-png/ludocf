/* Топтағы режимдердің клиент жағы (Команда): app.js-ті өзгертпей, оның соңында қосылады.
   index.html ішінде: <script src="app.js"></script> жолынан кейін <script src="modes.js"></script> */
(function () {
  'use strict';
  try {
    // мәтіндер
    const TN = { kk: '{l} командасы', ru: 'Команда {l}', uz: '{l} komanda' };
    Object.keys(TN).forEach(l => { if (typeof I18N !== 'undefined' && I18N[l]) I18N[l].teamN = TN[l]; });

    // команда белгісі (A / B) ойыншы карточкасында
    const css = document.createElement('style');
    css.textContent = '.tbadge{display:inline-block;margin-left:6px;padding:1px 7px;border-radius:8px;font-size:11px;font-weight:900;line-height:1.35;letter-spacing:.5px;color:#1b1200;background:#ffd96a;vertical-align:1px}' +
      '.tbadge[data-team="1"]{background:#8fd0ff;color:#04223a}.tbadge:empty{display:none}';
    document.head.appendChild(css);

    // 1) Серігінің тастарымен жүру: өз 4 тасы финишке жеткен ойыншы серіктестің тастарын таңдайды
    const _rt = renderTokens;
    renderTokens = function (g) {
      _rt(g);
      try {
        if (!g || g.mode !== 'team' || g.moveColor == null || g.phase !== 'move') return;
        const me = g.seats.find(s => s.id === S.me.id);
        if (!me || me.color !== g.turn || g.moveColor === me.color) return;
        for (let i = 0; i < 4; i++) { const el = tokEls[me.color + '-' + i]; if (el) el.classList.remove('can'); }
        const pick = [];
        (g.legal || []).forEach(i => {
          const el = tokEls[g.moveColor + '-' + i]; if (!el) return;
          const m = /translate\(\s*([-\d.]+)px\s*,\s*([-\d.]+)px/.exec(el.style.transform || ''); if (!m) return;
          el.classList.add('can'); pick.push({ i, x: +m[1], y: +m[2] - 0.35 });
        });
        S.pick = pick;
      } catch (e) { /* көрініс бұзылмайды */ }
    };

    // 2) A / B белгісі
    const _rg = renderGame;
    renderGame = function (g) {
      _rg(g);
      try {
        g.seats.forEach(seat => {
          const card = document.getElementById('card' + seat.color); if (!card) return;
          let b = card.querySelector('.tbadge');
          if (!b) { b = document.createElement('span'); b.className = 'tbadge'; const sub = card.querySelector('.sub'); if (sub) sub.appendChild(b); else return; }
          b.textContent = seat.team == null ? '' : (seat.team === 0 ? 'A' : 'B');
          b.dataset.team = seat.team == null ? '' : String(seat.team);
        });
      } catch (e) { /* ештеңе */ }
    };

    // 3) Ойын соңы: «A командасы жеңді»
    const _ro = renderOver;
    renderOver = function (g) {
      _ro(g);
      try { if (g.mode === 'team' && g.winTeam != null) document.getElementById('oName').textContent = t('teamN').replace('{l}', g.winTeam === 0 ? 'A' : 'B'); } catch (e) { /* ештеңе */ }
    };
  } catch (e) { console.error('modes.js:', e); }
})();
