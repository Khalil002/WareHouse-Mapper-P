// Applies the saved light/dark choice before the page paints (a file, so the CSP needs no inline script).
try {
  const t = localStorage.getItem('warehousemapper.theme');
  if (t) document.documentElement.dataset.theme = t;
} catch { /* storage unavailable */ }
