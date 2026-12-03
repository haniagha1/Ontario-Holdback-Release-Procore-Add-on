// A small JSON-file database. Fine for one server and a handful of users; swap for a real database before scaling out.
//
// Shape:
//   sessions:  { [sid]: { userId?, oauthState?, returnTo?, createdAt, seenAt, host? (set for sessions on the dev address, DEV_URL) } }
//   users:     { [procoreUserId]: { id, name, login, tokens: sealed string, companyId?, projectId?, profile, settings,
//                                   projectAccess: { [companyId]: { ids: number[], checkedAt } },
//                                   role?: 'admin' | 'editor' | 'viewer' | 'none' (set for this person; wins over the company's access rules), roleHistory?, lastSeenAt? } }
//   companies: { [companyId]: { name, templateAccess?: { templates: { [Procore company permission template name]: permission }, others: permission,
//                                                    updatedAt, updatedBy },
//                               templateSync?: { templates: [name], users: { [procoreUserId]: template name },
//                                                syncedAt, syncedBy, error }   (read with an admin's token, see syncProcoreTemplates),
//                               (access / roleSync: project-role rules from earlier versions, no longer used)
//                               releases: { [contractId|YYYY-MM-DD]: { processedAt? (Form 6 published), releasedAt?, by?, contractor?, projectName? } },
//                               (packages: monthly release packages from earlier versions, dropped on load – see openDb)
//                               projects: { [projectId]: { name, premises, overrides, contractOverrides, contracts, syncedAt } } } }
//   signups:   { [email, lower case]: { name, company, email, projects, message, createdAt, updatedAt,
//                                       status?, notes?, reviewedAt?, reviewedBy? (set on the operator console) } }   (sign up for updates, landing page)
//   clients:   { [procoreCompanyId]: { name, status: 'active' | 'trial' | 'off', adminEmails: [], since, updatedAt, updatedBy } }
//              (kept on the operator console; the app doesn't check it yet – multi-client plan, Phase 1b)
//   indexNow:  { [public page path]: updated }   (pages already submitted to IndexNow, server/indexnow.js)
//   operator:  { sessions: { [sha256(sid)]: { email, createdAt, seenAt } }, links: { [sha256(token)]: { email, expiresAt } },
//                campaignLinks: [{ id, name, page, source, medium, campaign, content, createdAt, createdBy }] }
//              (operator console sign-in, server/operator.js)
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export function openDb(dir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'db.json');
  let data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  data.sessions ||= {}; data.users ||= {}; data.companies ||= {}; data.signups ||= {}; data.clients ||= {}; data.indexNow ||= {};
  data.operator ||= {}; data.operator.sessions ||= {}; data.operator.links ||= {};
  // No package system any more (2026-12-02): each contract is released on its own. Old package records are dropped;
  // their Published marks are release records, which stay.
  for (const c of Object.values(data.companies)) delete c.packages;

  let timer = null;
  const flush = () => {
    timer = null;
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify(data));
    renameSync(tmp, file);
  };

  return {
    data,
    /** Persist soon (coalesces bursts of writes). */
    save() { if (!timer) timer = setTimeout(flush, 50); },
    flush() { if (timer) { clearTimeout(timer); flush(); } },
    company(id) {
      const c = (data.companies[id] ||= {});
      c.releases ||= {}; c.projects ||= {};
      return c;
    },
    project(companyId, projectId) {
      const p = (this.company(companyId).projects[projectId] ||= {});
      p.overrides ||= {}; p.contractOverrides ||= {};
      return p;
    }
  };
}
