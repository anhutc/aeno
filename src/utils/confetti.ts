import confetti from 'canvas-confetti';

/**
 * Bắn pháo hoa ăn mừng khi một người trả hết nợ hoặc hoàn thành tất toán
 */
export const triggerSettledCelebration = () => {
  try {
    // Đợt 1: Bắn tung hoa từ giữa màn hình
    confetti({
      particleCount: 90,
      spread: 80,
      origin: { y: 0.6 },
      colors: ['#10b981', '#14b8a6', '#06b6d4', '#f59e0b', '#ec4899', '#8b5cf6'],
      zIndex: 99999,
    });

    // Đợt 2: Hai bên hông bắn chéo sang nhau
    setTimeout(() => {
      confetti({
        particleCount: 50,
        angle: 60,
        spread: 60,
        origin: { x: 0.05, y: 0.7 },
        colors: ['#10b981', '#34d399', '#f59e0b', '#fbbf24'],
        zIndex: 99999,
      });
      confetti({
        particleCount: 50,
        angle: 120,
        spread: 60,
        origin: { x: 0.95, y: 0.7 },
        colors: ['#06b6d4', '#38bdf8', '#ec4899', '#f472b6'],
        zIndex: 99999,
      });
    }, 250);
  } catch (e) {
    console.error('Confetti error:', e);
  }
};

