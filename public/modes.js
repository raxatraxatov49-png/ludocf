/* Топтағы режимдердің клиент жағы (Команда): app.js-ті өзгертпей, оның соңында қосылады.
   index.html ішінде: <script src="app.js"></script> жолынан кейін <script src="modes.js"></script> */
(function () {
  'use strict';
  try {
    const TN = { kk: '{l} командасы', ru: 'Команда {l}', uz: '{l} komanda' };
    Object.keys(TN).forEach(l => { if (typeof I18N !== 'undefined' && I18N[l]) I18N[l].teamN = TN[l]; });

    const css = document.createElement('style');
    css.textContent =
      '.tbadge{display:inline-block;margin-left:6px;padding:1px 7px;border-radius:8px;font-size:11px;font-weight:900;line-height:1.35;letter-spacing:.5px;color:#1b1200;background:#ffd96a;vertical-align:1px}' +
      '.tbadge[data-team="1"]{background:#8fd0ff;color:#04223a}.tbadge:empty{display:none}' +
      /* шығып кеткен серіктің кезегінде оның карточкасы жарық және басылатын болады */
      '.takeover{opacity:1!important;filter:none!important;pointer-events:auto!important}';
    document.head.appendChild(css);

    /* Тақтадағы A / B белгілері: үй аймақтарының ортаға қараған бұрыштарында (қызыл+сары = A, жасыл+көк = B) */
    const NS = 'http://www.w3.org/2000/svg';
    const TAGS = [[5.45, 5.45, 0], [9.55, 5.45, 1], [9.55, 9.55, 0], [5.45, 9.55, 1]];   // қызыл, жасыл, сары, көк
    function drawTags(g) {
      const svg = document.getElementById('board'); if (!svg) return;
      let grp = document.getElementById('teamTags');
      if (!g || g.mode !== 'team') { if (grp) grp.remove(); return; }
      if (grp && grp.parentNode === svg) return;
      if (grp) grp.remove();
      grp = document.createElementNS(NS, 'g'); grp.id = 'teamTags'; grp.setAttribute('pointer-events', 'none');
      TAGS.forEach(([x, y, tm]) => {
        const c = document.createElementNS(NS, 'circle');
        c.setAttribute('cx', x); c.setAttribute('cy', y); c.setAttribute('r', '.42');
        c.setAttribute('fill', tm === 0 ? '#ffd96a' : '#8fd0ff'); c.setAttribute('stroke', '#fff'); c.setAttribute('stroke-width', '.07');
        const tx = document.createElementNS(NS, 'text');
        tx.setAttribute('x', x); tx.setAttribute('y', y + .02); tx.setAttribute('text-anchor', 'middle'); tx.setAttribute('dominant-baseline', 'central');
        tx.setAttribute('font-size', '.56'); tx.setAttribute('font-weight', '900'); tx.setAttribute('font-family', 'system-ui,sans-serif');
        tx.setAttribute('fill', tm === 0 ? '#3a2600' : '#04223a'); tx.textContent = tm === 0 ? 'A' : 'B';
        grp.appendChild(c); grp.appendChild(tx);
      });
      svg.appendChild(grp);
    }

    /* Жүргізуші: команда режимінде шыққан серіктің кезегінде де серігі жүреді (g.actor) */
    const _rt = renderTokens;
    renderTokens = function (g) {
      _rt(g);
      try {
        if (!g || g.mode !== 'team' || g.moveColor == null || g.phase !== 'move' || g.actor !== S.me.id) return;
        const me = g.seats.find(s => s.id === S.me.id);
        if (!me || (me.color === g.turn && g.moveColor === me.color)) return;   // әдеттегі жағдайды app.js өзі шешеді
        if (g.moveColor !== me.color) for (let i = 0; i < 4; i++) { const el = tokEls[me.color + '-' + i]; if (el) el.classList.remove('can'); }
        const pick = [];
        (g.legal || []).forEach(i => {
          const el = tokEls[g.moveColor + '-' + i]; if (!el) return;
          const m = /translate\(\s*([-\d.]+)px\s*,\s*([-\d.]+)px/.exec(el.style.transform || ''); if (!m) return;
          el.classList.add('can'); pick.push({ i, x: +m[1], y: +m[2] - 0.35 });
        });
        S.pick = pick;
      } catch (e) { /* көрініс бұзылмайды */ }
    };

    const _rg = renderGame;
    renderGame = function (g) {
      _rg(g);
      try {
        drawTags(g);
        g.seats.forEach(seat => {
          const card = document.getElementById('card' + seat.color); if (!card) return;
          let b = card.querySelector('.tbadge');
          if (!b) { b = document.createElement('span'); b.className = 'tbadge'; const sub = card.querySelector('.sub'); if (sub) sub.appendChild(b); else return; }
          b.textContent = seat.team == null ? '' : (seat.team === 0 ? 'A' : 'B');
          b.dataset.team = seat.team == null ? '' : String(seat.team);
          card.classList.remove('takeover');
        });
        // шыққан серіктің кезегі: оның кубигін серігі лақтырады
        if (g.mode === 'team' && g.winner === null && g.actor === S.me.id) {
          const turnSeat = g.seats.find(s => s.color === g.turn), me = g.seats.find(s => s.id === S.me.id);
          if (turnSeat && me && turnSeat.left && turnSeat !== me) {
            const card = document.getElementById('card' + g.turn), die = card && card.querySelector('.die');
            if (card && die) {
              card.classList.add('takeover');
              die.classList.toggle('ready', g.phase === 'roll' && !S.animating && !(S.dieBusy && S.dieBusy[g.turn]));
            }
            const hint = document.getElementById('hint');
            if (hint && g.phase !== 'over' && (g.phase === 'roll' || g.phase === 'move')) {
              hint.textContent = (g.phase === 'roll' ? '🎲 ' + t('hintRoll') : '👆 ' + t('hintMove')) + ' (' + (turnSeat.color === 0 ? '🔴' : turnSeat.color === 1 ? '🟢' : turnSeat.color === 2 ? '🟡' : '🔵') + ')';
              hint.classList.remove('empty'); hint.classList.add('mine');
            }
          }
        }
      } catch (e) { /* ештеңе */ }
    };

    const _ro = renderOver;
    renderOver = function (g) {
      _ro(g);
      try { if (g.mode === 'team' && g.winTeam != null) document.getElementById('oName').textContent = t('teamN').replace('{l}', g.winTeam === 0 ? 'A' : 'B'); } catch (e) { /* ештеңе */ }
    };
  } catch (e) { console.error('modes.js:', e); }
})();
