/* TOEZ 웨이팅 — QR 안내판 인쇄 버튼 */
(() => {
  'use strict';
  const btn = document.getElementById('printBtn');
  if (btn) {
    btn.addEventListener('click', () => window.print());
  }
})();
