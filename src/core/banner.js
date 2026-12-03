// AppBanner – the top banner on every app page: page links, and (with Procore) who is signed in + Sign out.
// The markup is in each page (so it shows at once); this fills in the user and the sign-out button,
// adds the Admin link for admins and a "View only" tag for people without edit access.
//   AppBanner.init(store)   store: LocalStore or RemoteStore (see remote-store.js)
//   AppBanner.canEdit(store) – may this person change release tracking and contract details? (always true in local mode)
const AppBanner = {
  canEdit: store => !(store && store.remote) || !!(store.sessionInfo && store.sessionInfo.canEdit),

  init(store) {
    const $ = id => document.getElementById(id);

    // The company/project in the URL (from Procore) couldn't be selected – say so under the banner.
    const banner = document.querySelector('.app-banner');
    if (store && store.contextError && banner && !$('context-error')) {
      const div = document.createElement('div');
      div.id = 'context-error'; div.className = 'notice'; div.setAttribute('role', 'alert');
      div.style.cssText = 'max-width:1440px;margin:12px auto 0;box-sizing:border-box';
      div.textContent = store.contextError;
      banner.after(div);
    }

    const session = store && store.remote && store.sessionInfo;
    const user = session && session.user;
    const nav = document.querySelector('.app-banner .app-nav');
    if (nav && session && session.isAdmin && !nav.querySelector('a[href="admin.html"]')) {
      const a = document.createElement('a');
      a.href = 'admin.html'; a.textContent = 'Admin';
      if (/\/admin\.html$/.test(location.pathname)) a.className = 'on';
      nav.appendChild(a);
    }
    this.showProject(store);
    const box = $('app-user');
    if (!box) return;
    if (!user) { box.hidden = true; return; }
    const name = (user.name || user.login || '').trim();
    $('app-user-name').textContent = name;
    $('app-user-name').title = user.login || '';
    if (!session.canEdit && !box.querySelector('.role-tag')) {
      const tag = document.createElement('span');
      tag.className = 'role-tag'; tag.textContent = 'View only';
      tag.title = 'You can see contracts and download Form 6s. Ask an admin for edit access.';
      box.insertBefore(tag, $('app-signout'));
    }
    $('app-avatar').textContent = name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || '?';
    $('app-signout').addEventListener('click', () => store.signOut());
    box.hidden = false;
  },

  /** The selected project's name next to the app name (Procore only). Call again after the project changes. */
  async showProject(store) {
    const brand = document.querySelector('.app-banner .brand');
    if (!brand || !store || !store.remote) return;
    let el = document.querySelector('.app-banner .app-project');
    if (!el) {
      el = document.createElement('span');
      el.className = 'app-project'; el.hidden = true;
      brand.after(el);
    }
    let name = '';
    try { name = (await store.getDefaultProject()).name || ''; } catch (e) { /* no project chosen yet */ }
    el.textContent = name;
    el.title = name ? 'Project: ' + name : '';
    el.hidden = !name;
  }
};
