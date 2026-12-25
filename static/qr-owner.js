/* TOEZ 웨이팅 — 사장님 카운터 QR 인쇄 (A4 / 작은 카드 A5) */
(() => {
  'use strict';

  const printBtn = document.getElementById('printBtn');
  const cardPrintBtn = document.getElementById('cardPrintBtn');

  const resetCardMode = () => document.body.classList.remove('print-card');

  if (printBtn) {
    printBtn.addEventListener('click', () => {
      resetCardMode();
      window.print();
    });
  }

  if (cardPrintBtn) {
    cardPrintBtn.addEventListener('click', () => {
      document.body.classList.add('print-card');
      window.print();
    });
  }

  window.addEventListener('afterprint', resetCardMode);
})();
