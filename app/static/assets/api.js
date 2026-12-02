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
    /* 删除项目：后端会连同目录里的视频/歌词一起删掉（不可恢复）。 */
    deleteProject: function (id) {
      return sendJSON('DELETE', base(id), {});
    },
    /* 启动页按本机路径导入：后端直接读源文件复制进项目目录（不再走浏览器上传）。 */
    importProject: function (videoPath, lyricPath, name) {
      var body = { video: String(videoPath || ''), lyric: String(lyricPath || '') };
      var n = String(name == null ? '' : name).trim();
      if (n) body.name = n;
      return sendJSON('POST', '/api/projects/import', body);
    },
    lyrics: function (id) {
      return getJSON(base(id) + '/lyrics');
    },
    saveLyrics: function (id, payload) {
      return sendJSON('PUT', base(id) + '/lyrics', payload);
    },
    /* 新工程（v2 预处理）统一保存入口：body = v2 文档，
     * 后端 normalize → 写 lyrics.json → 重生成 _qrc.txt，回 {doc, qrc_name, first_ms}。
     * legacy 工程仍走 saveLyrics / syncLyrics，行为不变。 */
    savePreprocessed: function (id, doc) {
      return sendJSON('POST', base(id) + '/lyrics/save', doc);
    },
    /* 初稿快照 {name, text, hash, mtime_ns}；工程无初稿时 404 */
    draft: function (id) {
      return getJSON(base(id) + '/lyrics/draft');
    },
    /* 同步：doc=完整歌词模型 → 写回初稿 txt + lyrics.json，回 {name, text, hash, mtime_ns} */
    syncLyrics: function (id, doc) {
      return sendJSON('POST', base(id) + '/lyrics/sync', doc);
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
