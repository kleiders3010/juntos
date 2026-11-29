// The privacy page: the reader's language first (the one chosen in the app, else the browser's). APP-RULES 263.
let want = null;
try { want = localStorage.getItem("juntos.lang"); } catch {}
want = want || navigator.language || "en";
const es = document.getElementById("es"), en = document.getElementById("en");
if (/^es/i.test(want) && es && en) {
  en.before(es);
  document.documentElement.lang = "es";
  if (es.dataset.title) document.title = es.dataset.title;
}
