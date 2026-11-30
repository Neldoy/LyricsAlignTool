/* api.js — 后端 HTTP 接口封装（原生 fetch，无依赖）
 * 契约见 docs/DESIGN.md §2：所有响应 JSON，错误统一 {error:"中文说明"}。 */
(function () {
  'use strict';

  function enc(id) {
    return encodeURIComponent(String(id));
  }

  function readJson(res) {
    return res.text().then(function (text) {
      var data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch (e) {
          data = null;
        }
      }
      if (!res.ok) {
        var msg = (data && data.error) ? data.error : ('HTTP ' + res.status);
        var err = new Error(msg);
        err.status = res.status;
        throw err;
      }
      if (data === null) throw new Error('响应不是合法 JSON');
      return data;
    });
  }

  function getJSON(url) {
    return fetch(url, { method: 'GET', cache: 'no-store' }).then(readJson);
  }

  function sendJSON(method, url, body) {
    return fetch(url, {
      method: method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(readJson);
  }

  var base = function (id) { return '/api/projects/' + enc(id); };

  window.Api = {
    projects: function () {
      return getJSON('/api/projects');
    },
    upload: function (formData) {
      return fetch('/api/projects/upload', { method: 'POST', body: formData }).then(readJson);
    },
    lyrics: function (id) {
      return getJSON(base(id) + '/lyrics');
    },
    saveLyrics: function (id, payload) {
      return sendJSON('PUT', base(id) + '/lyrics', payload);
    },
    importLyrics: function (id, text, durationMs) {
      return sendJSON('POST', base(id) + '/lyrics/import', {
        text: String(text || ''),
        duration_ms: Math.max(0, Math.round(durationMs || 0))
      });
    },
    peaks: function (id, track) {
      return getJSON(base(id) + '/peaks?track=' + encodeURIComponent(track));
    },
    spectrum: function (id, track) {
      return getJSON(base(id) + '/spectrum?track=' + encodeURIComponent(track));
    },
    audioUrl: function (id, track) {
      return base(id) + '/audio?track=' + encodeURIComponent(track);
    },
    videoUrl: function (id) {
      return base(id) + '/video';
    },
    exportUrl: function (id) {
      return base(id) + '/lyrics/export';
    }
  };
})();
