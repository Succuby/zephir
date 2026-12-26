
;/* Zephir for Android: new-message alerts.
 * The app appends this to the socket.io client the server sends, so alerts work
 * with any server version. It watches the same live connection as the chat page
 * and passes only the chat's name to the phone, never a message. */
(() => {
  const phone = window.ZephirAlerts;
  const realIo = window.io;
  if (!phone || !realIo) return;

  const users = new Map(), convs = new Map(), seen = new Set(), ringing = new Set();
  let me = null, socket = null, hadHello = false;

  const onScreen = () => document.visibilityState === 'visible' && phone.isForeground();
  const title = (c) => {
    if (c.type === 'group') return `#${c.name}`;
    const other = users.get(c.members.find((id) => id !== me));
    return other ? `@${other.name}` : '@(left)';
  };
  const openTitle = () => document.querySelector('.conv-item.active .name')?.textContent;

  function ring(m) {
    const c = convs.get(m.convId);
    if (!c || (onScreen() && openTitle() === title(c))) return; // already looking at it
    ringing.add(c.id);
    phone.notify(c.id, title(c));
  }
  function clearOpen() {
    if (!onScreen()) return;
    const open = openTitle();
    for (const id of [...ringing]) {
      const c = convs.get(id);
      if (!c || title(c) === open) { ringing.delete(id); phone.clear(id); }
    }
  }

  function watch(s) {
    socket = s;
    s.on('hello', (d) => {
      const missed = hadHello; // reconnecting: anything unseen arrived while we were away
      hadHello = true;
      me = d.me.id;
      users.clear(); convs.clear();
      for (const u of d.users) users.set(u.id, u);
      for (const c of d.convs) convs.set(c.id, c);
      for (const m of d.messages) {
        const isNew = !seen.has(m.id) && m.senderId !== me;
        seen.add(m.id);
        const waiting = !onScreen() && convs.get(m.convId)?.type === 'dm' && m.readAt === null;
        if (isNew && (missed || waiting)) ring(m);
      }
      phone.ready();
    });
    s.on('msg', (m) => {
      if (seen.has(m.id)) return;
      seen.add(m.id);
      if (m.senderId !== me) ring(m);
    });
    s.on('conv', (d) => {
      for (const u of d.users) users.set(u.id, u);
      convs.set(d.conv.id, d.conv);
    });
    s.on('user', (u) => users.set(u.id, u));
    s.on('gone', (d) => seen.delete(d.id));
    s.on('conv-gone', (d) => { convs.delete(d.convId); ringing.delete(d.convId); phone.clear(d.convId); });
    return s;
  }

  window.io = Object.assign((...args) => watch(realIo(...args)), realIo);
  document.addEventListener('visibilitychange', clearOpen);
  document.addEventListener('click', () => setTimeout(clearOpen, 50));
  window.zephirResumed = clearOpen;
  window.zephirReconnect = () => { if (socket && !socket.connected) socket.connect(); };
})();
