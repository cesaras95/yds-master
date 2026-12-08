// js/sync.js : Cihazlar arası otomatik eşitleme.
// İlerleme, kullanıcının kendi GitHub hesabındaki gizli bir gist'te (ydsmaster-ilerleme.json) tutulur.
// Her cihaz açılışta oradaki kaydı alır, kendi kaydıyla birleştirir ve sonucu geri yazar.
// Birleştirme hiçbir cevabı silmez: iki cihazda çözülen sorular toplanır, kelimelerde en yeni durum kazanır.
(function () {
  "use strict";
  var APP = window.YDS_APP;
  if (!APP) return;

  var CFG_KEY = "ydsmaster.sync";
  var FILE = "ydsmaster-ilerleme.json";
  var DESC = "YDS Master ilerleme kaydı (otomatik eşitleme)";
  var API = "https://api.github.com";
  var TOKEN_URL = "https://github.com/settings/tokens/new?scopes=gist&description=YDS%20Master%20esitleme";

  // ---------- Ayarlar (bu cihazda) ----------
  function cfg() {
    try { return JSON.parse(localStorage.getItem(CFG_KEY)) || {}; } catch (e) { return {}; }
  }
  function setCfg(c) {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(c)); } catch (e) {}
  }
  var status = { state: cfg().token ? "idle" : "off", msg: "", at: cfg().lastSync || 0 };

  // ---------- Birleştirme ----------
  // İki kaydı (bu cihaz ve bulut) tek kayda çevirir. Sıralama önemli değil: merge(a,b) ile merge(b,a) aynı sonucu verir.
  function num(x) { return typeof x === "number" ? x : 0; }
  function merge(a, b) {
    a = a || {}; b = b || {};
    var out = Object.assign({}, b, a);
    var resetAt = Math.max(num(a.resetAt), num(b.resetAt));
    if (resetAt) out.resetAt = resetAt;
    out.upd = Math.max(num(a.upd), num(b.upd));

    // Soru cevapları: iki listedeki bütün denemeler, tekrarsız ve zamana göre sıralı.
    var attempts = {};
    var aa = a.attempts || {}, ba = b.attempts || {};
    Object.keys(aa).concat(Object.keys(ba)).forEach(function (id) {
      if (attempts[id]) return;
      var seen = {}, list = [];
      (aa[id] || []).concat(ba[id] || []).forEach(function (x) {
        if (!x || num(x.at) <= resetAt) return;
        var k = x.at + "|" + x.c + "|" + (x.src || "");
        if (seen[k]) return;
        seen[k] = 1; list.push(x);
      });
      list.sort(function (p, q) { return p.at - q.at; });
      if (list.length) attempts[id] = list;
    });
    out.attempts = attempts;

    // Deneme sınavları: geçmiş birleşir; yarım kalan sınavlardan teslim edilmemiş ve en son dokunulanı kalır.
    var am = a.mock || {}, bm = b.mock || {};
    var hist = [], hseen = {}, started = {};
    (am.history || []).concat(bm.history || []).forEach(function (h) {
      if (!h || num(h.at) <= resetAt || hseen[h.at]) return;
      hseen[h.at] = 1; hist.push(h); started[h.startedAt] = 1;
    });
    hist.sort(function (p, q) { return p.at - q.at; });
    var active = null;
    [am.active, bm.active].forEach(function (x) {
      if (!x || started[x.startedAt] || num(x.startedAt) <= resetAt) return;
      if (!active || num(x.upd || x.startedAt) > num(active.upd || active.startedAt)) active = x;
    });
    out.mock = { active: active, history: hist };

    // Kelimeler: her kelimede en son çalışılan durum geçerli.
    var al = a.learn || {}, bl = b.learn || {};
    var words = {}, aw = al.words || {}, bw = bl.words || {};
    Object.keys(aw).concat(Object.keys(bw)).forEach(function (k) {
      var x = aw[k], y = bw[k], pick = !x ? y : !y ? x : (num(y.at) > num(x.at) ? y : x);
      if (pick && (!resetAt || num(pick.at) > resetAt)) words[k] = pick;
    });
    // Kelime defteri: eklenme ve çıkarılma zamanları karşılaştırılır, sonuncusu kazanır.
    var saved = {}, unsaved = {};
    var as = al.saved || {}, bs = bl.saved || {}, au = al.unsaved || {}, bu = bl.unsaved || {};
    Object.keys(as).concat(Object.keys(bs), Object.keys(au), Object.keys(bu)).forEach(function (k) {
      if (saved[k] || unsaved[k]) return;
      var s = Math.max(num(as[k]), num(bs[k])), u = Math.max(num(au[k]), num(bu[k]));
      if (s > u && s > resetAt) saved[k] = s; else if (u >= s && u > resetAt) unsaved[k] = u;
    });
    out.learn = Object.assign({}, bl, al, { words: words, saved: saved, unsaved: unsaved });
    return out;
  }

  // ---------- GitHub gist ----------
  function gh(path, opts) {
    opts = opts || {};
    var headers = { "Accept": "application/vnd.github+json", "Authorization": "Bearer " + cfg().token };
    if (opts.body) headers["Content-Type"] = "application/json";
    return fetch(API + path, { method: opts.method || "GET", headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined, cache: "no-store" })
      .then(function (r) {
        if (r.status === 401) throw new Error("AUTH");
        if (r.status === 403 || r.status === 404) throw new Error(r.status === 404 ? "NOGIST" : "FORBIDDEN");
        if (!r.ok) throw new Error("HTTP" + r.status);
        return r.json();
      });
  }
  // Bu hesaptaki bütün YDS Master gist'lerini bulur (en eskisi başta); hiç yoksa gizli (secret) bir tane açar.
  // İki cihaz aynı anda ilk kez bağlanırsa iki ayrı gist açılabilir. Bu yüzden her eşitlemede hepsi okunup
  // birleştirilir ve en eskisi ortak kayıt olarak kullanılır. Böylece cihazlar her zaman aynı deftere yazar.
  function findGists() {
    var found = [];
    function page(n) {
      return gh("/gists?per_page=100&page=" + n).then(function (list) {
        list.forEach(function (g) { if (g.files && g.files[FILE]) found.push(g); });
        if (list.length === 100 && n < 5) return page(n + 1);
        found.sort(function (a, b) { return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : (a.id < b.id ? -1 : 1); });
        if (found.length) return found.map(function (g) { return g.id; });
        var files = {}; files[FILE] = { content: JSON.stringify(APP.state) };
        return gh("/gists", { method: "POST", body: { description: DESC, public: false, files: files } }).then(function (g) { return [g.id]; });
      });
    }
    return page(1);
  }
  function readRemote(id) {
    return gh("/gists/" + id).then(function (g) {
      var f = g.files && g.files[FILE];
      if (!f) return {};
      if (!f.truncated) return f.content ? JSON.parse(f.content) : {};
      return fetch(f.raw_url, { cache: "no-store" }).then(function (r) { return r.json(); });   // 1 MB'tan büyük kayıt
    });
  }
  function writeRemote(id, data) {
    var files = {}; files[FILE] = { content: JSON.stringify(data) };
    return gh("/gists/" + id, { method: "PATCH", body: { files: files } });
  }

  // ---------- Eşitleme döngüsü ----------
  var busy = false, again = false, timer = null;
  function stable(o) { return JSON.stringify(o); }

  function sync() {
    var c = cfg();
    if (!c.token) return Promise.resolve();
    if (busy) { again = true; return Promise.resolve(); }
    busy = true; setStatus("busy", "Eşitleniyor…");
    var ids, remotes;
    return findGists().then(function (list) {
      ids = list;
      return Promise.all(ids.map(readRemote));
    }).then(function (rs) {
      remotes = rs;
      var local = APP.state, merged = local;
      rs.forEach(function (r) { if (r && !r.movedTo) merged = merge(merged, r); });
      if (stable(merged) !== stable(local)) APP.replaceState(merged);
      var writes = [];
      if (stable(merged) !== stable(rs[0])) writes.push(writeRemote(ids[0], merged));
      // Fazladan açılmış kayıtlar boşaltılıp ortak kayda yönlendirilir (içerikleri az önce birleştirildi).
      ids.slice(1).forEach(function (id, i) {
        if (!rs[i + 1] || rs[i + 1].movedTo !== ids[0]) writes.push(writeRemote(id, { movedTo: ids[0] }));
      });
      return Promise.all(writes);
    }).then(function () {
      var c2 = cfg(); c2.lastSync = Date.now(); c2.gistId = ids[0]; setCfg(c2);
      setStatus("ok", "", c2.lastSync);
    }).catch(function (err) {
      var m = err && err.message;
      if (m === "NOGIST") { again = true; setStatus("busy", "Kayıt dosyası yeniden aranıyor…"); return; }
      setStatus("err",
        m === "AUTH" ? "GitHub anahtarı geçersiz ya da süresi dolmuş. Yeni bir anahtar girmen gerekiyor." :
        m === "FORBIDDEN" ? "GitHub erişimi reddetti. Anahtarda “gist” yetkisinin işaretli olduğundan emin ol." :
        navigator.onLine === false ? "İnternet yok. Bağlantı gelince otomatik eşitlenecek." :
        "Eşitleme yapılamadı. Biraz sonra yeniden denenecek.");
    }).then(function () {
      busy = false;
      if (again) { again = false; schedule(1500); }
    });
  }
  function schedule(ms) {
    if (!cfg().token) return;
    clearTimeout(timer);
    timer = setTimeout(sync, ms);
  }

  // ---------- Durum göstergesi ----------
  function setStatus(s, msg, at) {
    status.state = s; status.msg = msg || "";
    if (at) status.at = at;
    var el = document.getElementById("sync-status");
    if (el) el.innerHTML = statusHtml();
  }
  function ago(t) {
    if (!t) return "henüz yok";
    var s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return "az önce";
    if (s < 3600) return Math.floor(s / 60) + " dk önce";
    return new Date(t).toLocaleString("tr-TR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  }
  function statusHtml() {
    if (status.state === "err") return '<div class="notice warn">' + APP.esc(status.msg) + "</div>";
    if (status.state === "busy") return '<p class="muted">' + APP.esc(status.msg) + "</p>";
    // İki cihazda bu satır aynıysa ikisi aynı kaydı kullanıyor demektir.
    var solved = Object.keys(APP.state.attempts || {}).length, g = cfg().gistId || "";
    return '<p class="muted">Son eşitleme: <b>' + ago(status.at) + "</b><br>Kayıtlı soru: <b>" + solved + "</b>" +
      (g ? " · Kayıt kodu: <b>" + APP.esc(g.slice(-4)) + "</b>" : "") + "</p>";
  }

  // ---------- Yedekleme sayfasındaki kart ----------
  function renderCard(el) {
    var c = cfg(), esc = APP.esc;
    if (!c.token) {
      el.innerHTML =
        '<div class="card"><h2>Cihazlar arası eşitleme</h2>' +
        "<p>Açarsan bilgisayardaki ve telefondaki ilerlemen kendiliğinden aynı kalır. Kayıt, GitHub hesabındaki gizli bir dosyada (gist) durur. Ayrı bir hesap açman gerekmez.</p>" +
        "<ol class=\"steps\">" +
        '<li><a href="' + TOKEN_URL + '" target="_blank" rel="noopener">Bu bağlantıyla</a> GitHub\'da yeni bir anahtar (token) oluştur. Yalnızca <b>gist</b> kutusu işaretli olsun. Süre (Expiration) olarak “No expiration” ya da 1 yıl seçebilirsin.</li>' +
        "<li>En alttaki <b>Generate token</b> düğmesine bas ve çıkan <code>ghp_</code> ile başlayan anahtarı kopyala.</li>" +
        "<li>Anahtarı aşağıya yapıştır ve <b>Eşitlemeyi aç</b>’a bas. Aynı anahtarı diğer cihazda da gir.</li></ol>" +
        '<label class="field">GitHub anahtarı<input id="sync-token" class="inp" type="password" autocomplete="off" spellcheck="false" placeholder="ghp_…"></label>' +
        '<div class="row" style="margin-top:12px"><button type="button" class="btn primary" id="sync-on">Eşitlemeyi aç</button></div>' +
        '<div id="sync-status">' + (status.state === "err" ? statusHtml() : "") + "</div>" +
        '<p class="muted" style="margin-top:10px">Anahtar yalnızca bu cihazda saklanır ve sadece gist’lere erişebilir. Soru verisi gist’e gitmez, yalnızca çözdüğün soruların ve kelimelerin kaydı gider.</p></div>';
      document.getElementById("sync-on").onclick = function () {
        var t = document.getElementById("sync-token").value.trim();
        if (!/^(ghp_|github_pat_)[A-Za-z0-9_]{20,}$/.test(t)) {
          document.getElementById("sync-status").innerHTML = '<div class="notice warn">Bu bir GitHub anahtarına benzemiyor. “ghp_” ile başlayan anahtarın tamamını yapıştır.</div>';
          return;
        }
        setCfg({ token: t });
        status = { state: "busy", msg: "Eşitleniyor…", at: 0 };
        renderCard(el);
        sync().then(function () { if (status.state === "err" && /anahtar/.test(status.msg)) { setCfg({}); } renderCard(el); });
      };
      return;
    }
    el.innerHTML =
      '<div class="card"><h2>Cihazlar arası eşitleme <span class="pill ok">Açık</span></h2>' +
      "<p>İlerlemen her değişiklikten birkaç saniye sonra ve uygulamayı her açtığında GitHub’daki kayıtla eşitlenir.</p>" +
      '<div id="sync-status">' + statusHtml() + "</div>" +
      '<div class="row" style="margin-top:12px"><button type="button" class="btn primary" id="sync-now">Şimdi eşitle</button> ' +
      '<button type="button" class="btn" id="sync-off">Bu cihazda kapat</button></div></div>';
    document.getElementById("sync-now").onclick = function () { sync(); };
    var off = document.getElementById("sync-off"), armed = false;
    off.onclick = function () {
      if (!armed) { armed = true; off.textContent = "Emin misin? Kapatmak için tekrar tıkla"; return; }
      setCfg({}); status = { state: "off", msg: "", at: 0 }; renderCard(el);
    };
  }

  // ---------- Tetikleyiciler ----------
  window.YDS_SYNC = {
    changed: function () { schedule(4000); },        // Her kayıttan 4 sn sonra (art arda cevaplar tek seferde gider)
    renderCard: renderCard,
    syncNow: sync,
    _merge: merge
  };
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") schedule(300);    // Uygulamaya dönünce diğer cihazdakini al
    else if (timer) { clearTimeout(timer); sync(); }               // Kapanırken bekleyen değişikliği hemen gönder
  });
  window.addEventListener("online", function () { schedule(500); });
  schedule(500);   // Açılışta
})();
