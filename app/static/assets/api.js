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
    /* 启动页上传表单：文件字段名用 `ocr`（后端新契约，见方案 §4.2）；
     * 旧字段 `lyric` 后端仍兼容，但新前端统一发 `ocr`，避免后端把 *_ocr.txt 当纯文本均分。 */
    buildUploadForm: function (videoFile, textFile, name) {
      var fd = new FormData();
      fd.append('video', videoFile);
      fd.append('ocr', textFile);
      var n = String(name == null ? '' : name).trim();
      if (n) fd.append('name', n);
      return fd;
    },
    /* 带上传进度（大视频要等很久，需要百分比反馈）；onProgress(0..100 或 null) */
    uploadWithProgress: function (formData, onProgress) {
      return new Promise(function (resolve, reject) {
        var xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/projects/upload');
        xhr.upload.onprogress = function (e) {
          if (onProgress) onProgress(e.lengthComputable ? Math.round(e.loaded / e.total * 100) : null);
        };
        xhr.onerror = function () { reject(new Error('网络错误')); };
        xhr.onload = function () {
          var data = null;
          try { data = JSON.parse(xhr.responseText); } catch (e) { /* 非 JSON 响应 */ }
          if (xhr.status >= 200 && xhr.status < 300 && data && data.id) { resolve(data); return; }
          reject(new Error((data && data.error) || ('HTTP ' + xhr.status)));
        };
        xhr.send(formData);
      });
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
