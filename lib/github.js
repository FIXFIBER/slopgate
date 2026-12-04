/* Minimal GitHub REST client. fetch only — no Octokit, nothing to keep up to date. */
'use strict';

const API = 'https://api.github.com';

function client(token, opts = {}) {
  const base = opts.base || API;

  async function call(path, o = {}) {
    const res = await fetch(base + path, {
      method: o.method || 'GET',
      headers: Object.assign({
        authorization: 'Bearer ' + token,
        accept: o.accept || 'application/vnd.github+json',
        'user-agent': 'slopgate',
        'x-github-api-version': '2022-11-28'
      }, o.body ? { 'content-type': 'application/json' } : {}),
      body: o.body ? JSON.stringify(o.body) : undefined
    });
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch (e) { /* plain text (diff) */ }
    if (!res.ok) {
      const msg = (data && data.message) || text.slice(0, 200);
      const err = new Error(`${o.method || 'GET'} ${path} → ${res.status} ${msg}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  return {
    call,
    diff: (owner, repo, n) => call(`/repos/${owner}/${repo}/pulls/${n}`, { accept: 'application/vnd.github.v3.diff' }),
    pr: (owner, repo, n) => call(`/repos/${owner}/${repo}/pulls/${n}`),
    comments: (owner, repo, n) => call(`/repos/${owner}/${repo}/issues/${n}/comments?per_page=100`),
    createComment: (owner, repo, n, body) => call(`/repos/${owner}/${repo}/issues/${n}/comments`, { method: 'POST', body: { body } }),
    updateComment: (owner, repo, id, body) => call(`/repos/${owner}/${repo}/issues/comments/${id}`, { method: 'PATCH', body: { body } }),
    checks: (owner, repo, sha) => call(`/repos/${owner}/${repo}/commits/${sha}/check-runs?check_name=slopgate&per_page=20`),
    createCheck: (owner, repo, body) => call(`/repos/${owner}/${repo}/check-runs`, { method: 'POST', body }),
    updateCheck: (owner, repo, id, body) => call(`/repos/${owner}/${repo}/check-runs/${id}`, { method: 'PATCH', body }),
    listPulls: (owner, repo, state = 'all', limit = 30) =>
      call(`/repos/${owner}/${repo}/pulls?state=${state}&sort=created&direction=desc&per_page=${Math.min(limit, 100)}`)
  };
}

module.exports = { client, API };
