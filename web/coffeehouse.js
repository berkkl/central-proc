const width = 512, floorHeight = 172, rowHeight = 43, rowSeats = 12;
const aisleY = 111;
const menu = { x: 358, y: 16, width: 59, height: 32 };
const palette = {
  antigravity: { hair: '#24202e', skin: '#d79465', style: 0 },
  codex: { hair: '#633527', skin: '#f4bd88', style: 1 },
  claude: { hair: '#b46b38', skin: '#e8ad79', style: 2 },
  grok: { hair: '#2d233b', skin: '#ad6d55', style: 3 },
};
const idleSeats = [[235, 103], [263, 103], [290, 103], [317, 103], [215, 143], [352, 143],
  [434, 148], [455, 148], [476, 148], [36, 116], [246, 153], [326, 116]];
const workSeats = [[67, 78], [147, 78], [67, 137], [147, 137], [377, 150]];
const planningSeat = [380, 70];
const annexSeat = index => [23 + index % rowSeats * 42, floorHeight + 33 + Math.floor(index / rowSeats) * rowHeight];

function appearance(agent, accent) {
  if (Object.hasOwn(palette, agent)) return { ...palette[agent], mug: accent };
  let hash = 2166136261;
  for (const letter of agent) hash = Math.imul(hash ^ letter.charCodeAt(0), 16777619);
  const seed = hash >>> 0;
  const hairs = ['#30242a', '#68402d', '#a15d32', '#d9a360', '#542c39', '#797080'];
  const skins = ['#eabb91', '#b87955', '#dda367', '#945a46', '#f3c9ab', '#bb805f'];
  const mug = '#' + [1, 3, 5].map(i => Math.round((parseInt(accent.slice(i, i + 2), 16) + 232) / 2).toString(16).padStart(2, '0')).join('');
  return { hair: hairs[seed % hairs.length], skin: skins[(seed >>> 8) % skins.length],
    style: (seed >>> 16) % 8, apron: ['#362b33', '#f2d196', '#bad3a3', '#bcd2dd'][(seed >>> 21) % 4], mug };
}
const labels = { orchestrator: 'Brewing', coder: 'Coding', reviewer: 'Auditing', scout: 'Scouting' };
const glyphs = {
  A: [2, 5, 7, 5, 5], B: [6, 5, 6, 5, 6], C: [3, 4, 4, 4, 3], D: [6, 5, 5, 5, 6],
  E: [7, 4, 6, 4, 7], G: [3, 4, 5, 5, 3], H: [5, 5, 7, 5, 5], I: [7, 2, 2, 2, 7],
  K: [5, 5, 6, 5, 5], L: [4, 4, 4, 4, 7], M: [5, 7, 7, 5, 5], N: [5, 7, 7, 7, 5], O: [7, 5, 5, 5, 7],
  P: [6, 5, 6, 4, 4], R: [6, 5, 6, 5, 5], S: [3, 4, 7, 1, 6], T: [7, 2, 2, 2, 2],
  U: [5, 5, 5, 5, 7], W: [5, 5, 7, 7, 5], '.': [0, 0, 0, 0, 2],
};

function rect(ctx, color, x, y, w, h) {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
}

function pixels(ctx, color, x, y, text, scale = 1) {
  Array.from(text.toUpperCase()).forEach((letter, index) => {
    glyphs[letter]?.forEach((row, j) => {
      for (let i = 0; i < 3; i++) if (row & (4 >> i)) rect(ctx, color, x + (index * 4 + i) * scale, y + j * scale, scale, scale);
    });
  });
}

function cup(ctx, x, y, color = '#f5cc9f') {
  rect(ctx, '#41271e', x - 1, y + 3, 7, 1);
  rect(ctx, color, x, y, 4, 3);
  rect(ctx, color, x + 4, y + 1, 2, 1);
  rect(ctx, '#73452d', x + 1, y, 2, 1);
}

function plant(ctx, x, y, tall = false) {
  const leaf = tall ? 8 : 3;
  rect(ctx, '#39271c', x - 8, y + 7, 16, 3);
  rect(ctx, '#a6543d', x - 5, y, 10, 8);
  rect(ctx, '#e08159', x - 6, y, 12, 3);
  rect(ctx, '#365347', x - 1, y - 11 - leaf, 2, 12 + leaf);
  rect(ctx, '#52754f', x - 6, y - 11, 6, 4);
  rect(ctx, '#679262', x + 1, y - 9, 7, 4);
  rect(ctx, '#84a773', x - 3, y - 13 - leaf, 5, 5);
  rect(ctx, '#52754f', x + 3, y - 15 - leaf, 4, 5);
}

function arch(ctx, x, y, w, h, door = false) {
  for (let row = 0; row < h; row++) {
    const inset = row < 12 ? Math.floor(12 - Math.sqrt(144 - (12 - row) ** 2)) : 0;
    rect(ctx, '#342125', x + inset, y + row, w - 2 * inset, 1);
    if (row > 1 && row < h - 2) rect(ctx, row < 19 ? '#5a5956' : '#857463', x + inset + 2, y + row, w - 2 * inset - 4, 1);
  }
  const street = y + h - 13;
  rect(ctx, '#45444a', x + 3, street - 8, w - 6, 18);
  for (let i = 0; i < w - 10; i += 7) {
    const tall = 7 + (i * 5 % 12);
    rect(ctx, i % 2 ? '#49454b' : '#56505a', x + 4 + i, street - tall, 6, tall + 5);
    rect(ctx, i % 3 ? '#b98f64' : '#e6bc7e', x + 6 + i, street - tall + 4, 2, 2);
  }
  rect(ctx, '#443033', x + Math.floor(w / 2) - 1, y + 2, 2, h - 3);
  rect(ctx, '#443033', x + 2, y + 20, w - 4, 2);
  rect(ctx, '#ac6e53', x - 2, y + h - 2, w + 4, 2);
  if (door) rect(ctx, '#e6b772', x + w - 7, y + h - 11, 3, 2);
}

function laptop(ctx, x, y, active = false, flicker = false) {
  if (active) rect(ctx, '#af9773', x - 10, y - 2, 20, 12);
  rect(ctx, '#30262c', x - 7, y, 14, 9);
  rect(ctx, active ? '#84c5ad' : '#514c50', x - 6, y + 1, 12, 6);
  if (active) {
    rect(ctx, '#e0f3c8', x - 4, y + 2, flicker ? 5 : 8, 1);
    rect(ctx, '#546d68', x - 4, y + 4, flicker ? 7 : 4, 1);
  }
  rect(ctx, '#71605b', x - 9, y + 8, 18, 2);
}

function cafeTable(ctx, x, y) {
  rect(ctx, '#624131', x - 24, y + 13, 47, 6);
  rect(ctx, '#49322e', x - 16, y + 5, 4, 13);
  rect(ctx, '#49322e', x + 12, y + 5, 4, 13);
  rect(ctx, '#54342b', x - 23, y - 2, 46, 14);
  rect(ctx, '#ae7450', x - 22, y - 4, 44, 13);
  rect(ctx, '#cd9364', x - 19, y - 5, 38, 10);
  rect(ctx, '#dcaa72', x - 18, y - 5, 36, 1);
  rect(ctx, '#82563e', x - 18, y + 9, 36, 1);
  laptop(ctx, x + 6, y - 4);
  cup(ctx, x - 14, y + 1);
}

function chaise(ctx, x, y, w, h, main) {
  const colors = main ? ['#602e27', '#a94b2e', '#ce643b', '#e37d47', '#f39860']
    : ['#4d322e', '#735044', '#a16d55', '#b48062', '#ce9b77'];
  rect(ctx, '#613d30', x - 3, y + h - 2, w + 6, 7);
  rect(ctx, '#3b2826', x + 3, y + h - 1, 5, 5);
  rect(ctx, '#3b2826', x + w - 8, y + h - 1, 5, 5);
  rect(ctx, colors[0], x + 2, y + 1, w - 4, h);
  rect(ctx, colors[1], x + 4, y, w - 8, h - 2);
  rect(ctx, colors[2], x + 6, y - 2, w - 12, h - 7);
  rect(ctx, colors[4], x + 9, y - 2, w - 18, 2);
  for (let i = 7; i < w - 14; i += main ? 27 : 22) {
    rect(ctx, colors[3], x + i, y + 12, main ? 25 : 20, h - 17);
    rect(ctx, colors[1], x + i, y + 11, main ? 25 : 20, 1);
    rect(ctx, colors[4], x + i + 1, y + h - 7, main ? 23 : 18, 1);
    rect(ctx, colors[1], x + i + 7, y + 5, 2, 1);
  }
  for (const arm of [x, x + w - 8]) {
    rect(ctx, colors[0], arm, y + 9, 8, h - 9);
    rect(ctx, colors[2], arm + 1, y + 7, 6, h - 12);
    rect(ctx, colors[4], arm + 2, y + 7, 4, 2);
  }
}

function floor(ctx, height, annex) {
  rect(ctx, '#58332e', 0, 0, width, 58);
  for (let y = 4; y < 53; y += 6) {
    for (let x = y % 4 ? -9 : 0; x < width; x += 18) {
      const tone = Math.abs((x * 21 + y * 14) % 5);
      rect(ctx, ['#633931', '#6b3d35', '#714238', '#5d362f', '#694038'][tone], x, y, 17, 5);
    }
  }
  rect(ctx, '#784c38', 0, 56, width, height - 56);
  for (let y = 57; y < height; y += 7) for (let x = -((y * 13) % 36); x < width; x += 39) {
    const tone = Math.abs((x * 27 + y * 7) % 5);
    rect(ctx, ['#936041', '#9e6949', '#9a6545', '#8b583e', '#a46d49'][tone], x, y, 38, 6);
    rect(ctx, '#ad7850', x + 2 + tone, y + 1, 12, 1);
    rect(ctx, '#895c42', x + 24 - tone, y + 4, 9, 1);
  }
  rect(ctx, '#382725', 0, 51, width, 5);
  rect(ctx, '#90583e', 0, 51, width, 1);
  rect(ctx, '#4a3029', 0, 56, width, 2);
  arch(ctx, 18, 14, 34, 44, true);
  arch(ctx, 70, 11, 56, 38);
  arch(ctx, 140, 11, 56, 38);
  arch(ctx, 439, 11, 56, 38);
  rect(ctx, '#8b4c34', 213, 11, 130, 29);
  rect(ctx, '#bc7050', 217, 14, 122, 23);
  rect(ctx, '#382723', 218, 15, 120, 21);
  rect(ctx, '#724631', 220, 17, 116, 17);
  rect(ctx, '#53352a', 222, 19, 112, 13);
  pixels(ctx, '#b9633b', 231, 22, 'CENTRAL PROC', 2);
  pixels(ctx, '#ffe2a6', 231, 21, 'CENTRAL PROC', 2);
  for (const x of [220, 335]) rect(ctx, '#efa95f', x, 24, 2, 2);
  rect(ctx, '#704631', menu.x, menu.y, menu.width, menu.height);
  rect(ctx, '#bd835a', 359, 16, 57, 2);
  rect(ctx, '#35443c', 360, 18, 55, 27);
  pixels(ctx, '#e9d7ab', 379, 21, 'MENU');
  for (let i = 0; i < 3; i++) {
    rect(ctx, '#91a18a', 368, 30 + i * 4, 17 + (i * 7 % 12), 1);
    rect(ctx, '#cad1ab', 400, 30 + i * 4, 6, 1);
  }
  for (const x of [62, 207, 351, 429]) {
    rect(ctx, '#402727', x, 9, 2, 16);
    rect(ctx, '#955939', x - 3, 26, 8, 4);
    rect(ctx, '#e7a763', x - 2, 28, 6, 4);
    rect(ctx, '#ffdf93', x - 1, 29, 4, 2);
  }
  plant(ctx, 9, 68, true);
  plant(ctx, 201, 65);
  plant(ctx, 397, 63, true);
  plant(ctx, 501, 148, true);
  rect(ctx, '#563029', 35, 81, 12, 3);
  rect(ctx, '#563029', 43, 59, 3, 14);
  rect(ctx, '#e7b481', 45, 59, 1, 16);
  rect(ctx, '#68412e', 37, 70, 9, 11);
  rect(ctx, '#ba7746', 38, 71, 7, 9);
  rect(ctx, '#57352d', 41, 73, 2, 2);
  rect(ctx, '#efba78', 41, 77, 3, 1);
  rect(ctx, '#7e5542', 192, 94, 181, 65);
  rect(ctx, '#95523d', 194, 91, 177, 66);
  rect(ctx, '#c38458', 198, 95, 169, 58);
  rect(ctx, '#8f5141', 201, 98, 163, 52);
  for (let x = 204; x < 361; x += 8) {
    rect(ctx, '#deb17a', x, 96, 3, 1);
    rect(ctx, '#deb17a', x, 151, 3, 1);
    for (let y = 103; y < 150; y += 8) {
      rect(ctx, '#ab6751', x + (y % 3), y, 3, 1);
      rect(ctx, '#764837', x + 1 + (y % 3), y - 1, 1, 3);
    }
  }
  chaise(ctx, 216, 76, 124, 27, true);
  chaise(ctx, 201, 117, 29, 25, false);
  chaise(ctx, 338, 117, 29, 25, false);
  rect(ctx, '#683f31', 253, 125, 67, 22);
  rect(ctx, '#5a362a', 256, 138, 5, 10);
  rect(ctx, '#5a362a', 312, 138, 5, 10);
  rect(ctx, '#a56a45', 251, 123, 69, 15);
  rect(ctx, '#c18556', 254, 123, 63, 9);
  rect(ctx, '#e3ae71', 254, 124, 63, 1);
  rect(ctx, '#e0b883', 280, 129, 13, 6);
  rect(ctx, '#963f33', 280, 129, 7, 5);
  cup(ctx, 265, 127);
  cup(ctx, 304, 129, '#9cc7b0');
  for (const [x, y] of workSeats) cafeTable(ctx, x, y + 1);
  rect(ctx, '#56382f', 405, 111, 93, 22);
  rect(ctx, '#75503b', 405, 114, 91, 12);
  rect(ctx, '#d39a57', 407, 113, 88, 3);
  for (let x = 411; x < 493; x += 6) rect(ctx, '#9c6c46', x, 117, 2, 8);
  rect(ctx, '#664439', 403, 94, 97, 16);
  rect(ctx, '#bc8858', 402, 91, 98, 15);
  rect(ctx, '#e2b279', 404, 92, 94, 2);
  rect(ctx, '#694844', 412, 83, 34, 16);
  rect(ctx, '#b78863', 413, 83, 32, 4);
  rect(ctx, '#dfbb8e', 414, 84, 30, 2);
  rect(ctx, '#46373c', 415, 89, 27, 7);
  rect(ctx, '#976549', 419, 89, 4, 2);
  rect(ctx, '#976549', 434, 89, 4, 2);
  cup(ctx, 419, 94);
  cup(ctx, 433, 94);
  rect(ctx, '#57413c', 451, 84, 10, 14);
  rect(ctx, '#bb9770', 451, 80, 10, 5);
  rect(ctx, '#eed7a5', 452, 79, 8, 2);
  rect(ctx, '#826358', 468, 86, 26, 13);
  rect(ctx, '#a68c76', 469, 86, 24, 8);
  rect(ctx, '#e3c994', 470, 87, 22, 1);
  for (let x = 471; x < 492; x += 7) {
    rect(ctx, '#78533c', x, 93, 5, 2);
    rect(ctx, '#e0ae69', x + 1, 92, 3, 2);
  }
  for (const x of [434, 455, 476]) {
    rect(ctx, '#553730', x - 5, 138, 10, 12);
    rect(ctx, '#bc8c61', x - 7, 136, 14, 5);
    rect(ctx, '#795540', x - 7, 140, 14, 1);
  }
  if (annex.length) {
    rect(ctx, '#714737', 0, 168, width, 3);
    rect(ctx, '#b37c52', 0, 171, width, 1);
  }
  for (const { target: [x, y], active } of annex) {
    if (active) {
      rect(ctx, '#56382f', x - 16, y, 32, 9);
      rect(ctx, '#bc8858', x - 15, y, 30, 4);
      cup(ctx, x - 12, y);
    } else {
      chaise(ctx, x - 13, y - 17, 26, 19, false);
    }
  }
  rect(ctx, '#53372c', 0, height - 6, width, 6);
  rect(ctx, '#795139', 0, height - 6, width, 1);
}

function sprite(ctx, look, x, y, accent, step = 0, working = false) {
  const { style, skin, hair, apron } = look;
  const ink = '#362629';
  rect(ctx, ink, x + 4, y, 8, 2);
  rect(ctx, ink, x + 2, y + 2, 12, 9);
  rect(ctx, hair, x + 3, y + 1, 10, 7);
  rect(ctx, skin, x + 4, y + 5, 8, 6);
  rect(ctx, hair, x + 4, y + 2, style % 4 === 2 ? 7 : 5, style === 6 ? 2 : 4);
  rect(ctx, hair, x + (style % 2 ? 3 : 11), y + 4, 2, style % 4 === 3 ? 8 : 5);
  if (style === 4 || style === 5) rect(ctx, hair, x + (style === 4 ? 1 : 12), y + 1, 3, 4);
  if (style === 0 || style === 3) rect(ctx, ink, x + 4, y + 7, 8, 1);
  rect(ctx, ink, x + 5, y + 8, 1, 1);
  rect(ctx, ink, x + 10, y + 8, 1, 1);
  rect(ctx, '#ac6656', x + 7, y + 10, 2, 1);
  rect(ctx, ink, x + 3, y + 11, 10, 9);
  rect(ctx, accent, x + 4, y + 12, 8, 6);
  if (apron) rect(ctx, apron, x + (style % 2 ? 7 : 5), y + 14, style % 2 ? 2 : 6, 4);
  rect(ctx, '#ead4b6', x + 7, y + 12, style === 1 ? 2 : 1, 3);
  rect(ctx, skin, x + 2, y + (working && step ? 14 : 16), 2, 2);
  rect(ctx, skin, x + 12, y + (working && !step ? 14 : 16), 2, 2);
  rect(ctx, style % 2 ? '#524455' : '#41363c', x + 4, y + 18, 8, 3);
  rect(ctx, ink, x + 3, y + 21 - step, 4, 2);
  rect(ctx, ink, x + 9, y + 20 + step, 4, 2);
}

export function portrait(agent, accent) {
  const canvas = document.createElement('canvas');
  canvas.className = 'portrait';
  canvas.width = 16;
  canvas.height = 16;
  canvas.setAttribute('aria-hidden', 'true');
  sprite(canvas.getContext('2d'), appearance(agent, accent), 0, 1, accent);
  return canvas;
}

function steam(ctx, x, y, frame) {
  const rise = frame % 12;
  for (let i = 0; i < 3; i++) {
    ctx.globalAlpha = (12 - rise) / 18;
    rect(ctx, '#f4dabe', x + ((rise + i) % 3 === 0 ? 1 : 0), y - Math.floor(rise / 2) - i * 2, 1, 1);
  }
  ctx.globalAlpha = 1;
}

function arc(ctx, from, to, time) {
  function point(t) {
    return [from.x + (to.x - from.x) * t, from.y - 16 + (to.y - from.y) * t - 115 * t * (1 - t)];
  }
  for (let i = 1; i < 22; i++) {
    const [x, y] = point(i / 22);
    rect(ctx, '#f1c185', Math.round(x), Math.round(y), 1, 1);
  }
  const [x, y] = point((time % 2400) / 2400);
  cup(ctx, Math.round(x) - 2, Math.round(y) - 2, '#fce1ad');
}

export function coffeehouse(canvas, tooltip, describe, select) {
  const ctx = canvas.getContext('2d');
  const backdrop = document.createElement('canvas');
  let height = floorHeight, scenery = '[]';
  backdrop.width = canvas.width = width;
  backdrop.height = canvas.height = height;
  ctx.imageSmoothingEnabled = false;
  floor(backdrop.getContext('2d'), height, []);
  let characters = [], drawOrder = [], handoffs = [], frame = null, last = -Infinity, hovered, focus;
  let shown = true, onScreen = true;
  const motion = matchMedia('(prefers-reduced-motion: reduce)');

  function drawing(time, animate = true) {
    const beat = animate ? Math.floor(time / 64) : 0;
    ctx.drawImage(backdrop, 0, 0);
    steam(ctx, 266, 125, beat);
    steam(ctx, 306, 127, beat + 4);
    steam(ctx, 441, 88, beat + 9);
    for (const person of characters) {
      const elapsed = animate ? Math.max(0, time - person.movedAt) : Infinity;
      let distance = elapsed * .13;
      let [x, y] = person.path[0];
      let walking = false;
      for (const [nextX, nextY] of person.path.slice(1)) {
        const length = Math.hypot(nextX - x, nextY - y);
        if (distance < length) {
          x += (nextX - x) * distance / length;
          y += (nextY - y) * distance / length;
          walking = true;
          break;
        }
        distance -= length;
        x = nextX;
        y = nextY;
      }
      person.x = Math.round(x);
      person.y = Math.round(y);
      person.walking = walking;
    }
    for (const { from, to, until } of handoffs) {
      const source = characters.find(person => person.agent === from), target = characters.find(person => person.agent === to);
      if (source && target && source !== target && Date.now() < until) arc(ctx, source, target, animate ? time : 1200);
    }
    drawOrder = [...characters].sort((a, b) => a.y - b.y);
    for (const person of drawOrder) {
      const { agent, x, y, active, walking, color, role, planning, look } = person;
      if (hovered === agent || focus === agent) {
        rect(ctx, '#4d342a', x - 11, y - 1, 22, 4);
        rect(ctx, color, x - 10, y + 1, 20, 1);
      }
      const bob = !active && !walking && (beat + look.style * 3) % 24 < 5 ? 1 : 0;
      sprite(ctx, look, x - 8, y - 23 - bob, color, walking || active ? Math.floor(beat / 2) % 2 : 0, active && !walking);
      if (!active && !walking) {
        cup(ctx, x + 5, y - 8 - bob, look.mug);
        steam(ctx, x + 7, y - 10, beat + look.style * 3);
      }
      if (active && !walking && !planning) laptop(ctx, x + 6, y - 3, true, beat % 6 < 3);
      if (active) {
        const tag = (Object.hasOwn(labels, role) ? labels[role] : 'Working') + '...';
        const badgeWidth = tag.length * 4 + 5;
        let left = Math.min(width - badgeWidth, Math.max(0, x - Math.floor(badgeWidth / 2))), top = y - 35;
        if (left < menu.x + menu.width && left + badgeWidth > menu.x && top < menu.y + menu.height) {
          left = x - badgeWidth - 10;
          top = y - 16;
        }
        rect(ctx, '#372630', left, top, badgeWidth, 10);
        rect(ctx, color, left, top + 9, badgeWidth, 1);
        pixels(ctx, '#ffe6c2', left + 3, top + 2, tag);
      }
    }
  }

  function tick(time) {
    frame = null;
    if (!shown || !onScreen || document.hidden || motion.matches) return;
    if (time - last >= 58) {
      last = time;
      drawing(time);
    }
    frame = requestAnimationFrame(tick);
  }

  function playback() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    if (!shown || !onScreen || document.hidden) return;
    if (motion.matches) drawing(performance.now(), false);
    else frame = requestAnimationFrame(tick);
  }

  const at = event => {
    const box = canvas.getBoundingClientRect();
    const x = (event.clientX - box.left) * width / box.width, y = (event.clientY - box.top) * height / box.height;
    return drawOrder.findLast(person => Math.abs(person.x - x) <= 12 && y >= person.y - 26 && y <= person.y + 5);
  };
  canvas.addEventListener('pointermove', event => {
    const person = at(event);
    const agent = person?.agent;
    if (agent === hovered) return;
    hovered = agent;
    canvas.classList.toggle('has-character', !!person);
    tooltip.hidden = !person;
    if (!person) return;
    const [heading, ...lines] = describe(person);
    const title = document.createElement('strong');
    title.textContent = heading;
    tooltip.replaceChildren(title, ...lines.map(line => {
      const row = document.createElement('span');
      row.textContent = line;
      return row;
    }));
    tooltip.style.setProperty('--tip-x', Math.min(85, Math.max(15, person.x / width * 100)) + '%');
    tooltip.style.setProperty('--tip-y', person.y / height * 100 + '%');
    if (motion.matches) playback();
  });
  canvas.addEventListener('pointerleave', () => {
    hovered = undefined;
    tooltip.hidden = true;
    canvas.classList.remove('has-character');
    if (motion.matches) playback();
  });
  canvas.addEventListener('click', event => {
    const person = at(event);
    if (person) select(person.agent);
  });
  document.addEventListener('visibilitychange', playback);
  motion.addEventListener('change', playback);
  new IntersectionObserver(([entry]) => { onScreen = entry.isIntersecting; playback(); }).observe(canvas);
  drawing(performance.now(), false);

  return {
    setVisible(visible) { shown = visible; tooltip.hidden = true; hovered = undefined; playback(); },
    update(friends, arcs, focused) {
      const time = performance.now();
      handoffs = arcs;
      focus = focused;
      const previousById = new Map(characters.map(person => [person.agent, person]));
      let idle = 0, work = 0, overflow = 0, planning = false;
      characters = friends.filter(friend => friend.enabled).map(friend => {
        const previous = previousById.get(friend.agent);
        const planHere = friend.active && friend.planning && !planning;
        if (planHere) planning = true;
        const target = (planHere ? planningSeat : friend.active ? workSeats[work++] : idleSeats[idle++]) ?? annexSeat(overflow++);
        const look = previous?.color === friend.color ? previous.look : appearance(friend.agent, friend.color);
        if (previous?.target === target || (previous?.target[0] === target[0] && previous.target[1] === target[1])) {
          return { ...previous, ...friend, look, planning: planHere };
        }
        const start = previous ? [previous.x, previous.y] : target;
        const path = previous ? [start, [start[0], aisleY], [target[0], aisleY], target] : [target];
        return { ...friend, look, planning: planHere, target, x: start[0], y: start[1], movedAt: time, path };
      });
      const annex = characters.filter(person => person.target[1] >= floorHeight);
      const scene = JSON.stringify(annex.map(person => [person.target, person.active]));
      if (scene !== scenery) {
        scenery = scene;
        height = floorHeight + Math.ceil(overflow / rowSeats) * rowHeight;
        backdrop.height = canvas.height = height;
        ctx.imageSmoothingEnabled = false;
        floor(backdrop.getContext('2d'), height, annex);
      }
      if (hovered && !characters.some(person => person.agent === hovered)) {
        tooltip.hidden = true;
        hovered = undefined;
        canvas.classList.remove('has-character');
      }
      if (motion.matches || frame === null) playback();
    },
  };
}
