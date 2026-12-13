import React, { useState, useEffect } from 'react';
import { Calendar } from 'lucide-react';

interface DateInputFieldProps {
  id?: string;
  value: string; // YYYY-MM-DD or ''
  onChange: (isoDate: string) => void;
  label?: string;
  required?: boolean;
  accentColor?: 'emerald' | 'amber';
}

export function getLocalIsoDate(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isValidIsoDate(iso: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((iso || '').trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const check = new Date(year, month - 1, day);
  return (
    check.getFullYear() === year &&
    check.getMonth() === month - 1 &&
    check.getDate() === day
  );
}

function buildIsoIfValid(day: number, month: number, year: number): string | null {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const check = new Date(year, month - 1, day);
  if (
    check.getFullYear() !== year ||
    check.getMonth() !== month - 1 ||
    check.getDate() !== day
  ) {
    return null;
  }
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function isoToDisplay(iso: string): string {
  if (!isValidIsoDate(iso)) return '';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

function getWeekdayLabel(iso: string): string {
  if (!isValidIsoDate(iso)) return '';
  const todayIso = getLocalIsoDate(0);
  if (iso === todayIso) return 'Hôm nay';
  if (iso === getLocalIsoDate(-1)) return 'Hôm qua';
  if (iso === getLocalIsoDate(-2)) return 'Hôm kia';
  const [y, m, d] = iso.split('-').map(Number);
  const dateObj = new Date(y, m - 1, d);
  const weekdays = ['Chủ nhật', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7'];
  return weekdays[dateObj.getDay()] || '';
}

function parseFlexibleDate(raw: string, allowShorthand = false): string | null {
  const clean = raw.trim();
  if (!clean) return null;

  if (isValidIsoDate(clean)) return clean;

  const sepMatch = /^(\d{1,2})[/\-.](\d{1,2})(?:[/\-.](\d{2,4}))?$/.exec(clean);
  if (sepMatch) {
    const day = Number(sepMatch[1]);
    const month = Number(sepMatch[2]);
    const rawYear = sepMatch[3];

    if (!rawYear) {
      if (!allowShorthand) return null;
      return buildIsoIfValid(day, month, new Date().getFullYear());
    }

    if (rawYear.length === 2) {
      if (!allowShorthand) return null;
      return buildIsoIfValid(day, month, 2000 + Number(rawYear));
    }

    if (rawYear.length === 4) {
      return buildIsoIfValid(day, month, Number(rawYear));
    }
    return null;
  }

  const digits = clean.replace(/\D/g, '');
  if (digits.length === 8) {
    const day = Number(digits.slice(0, 2));
    const month = Number(digits.slice(2, 4));
    const year = Number(digits.slice(4, 8));
    return buildIsoIfValid(day, month, year);
  }

  return null;
}

function formatForwardDateTyping(nextRaw: string, prevText: string): string {
  // Handle single-digit day/month followed by separator (e.g. "9/" -> "09/", "09/5/" -> "09/05/")
  const singleDaySlash = /^(\d)[/\-.]$/.exec(nextRaw);
  if (singleDaySlash) {
    return `0${singleDaySlash[1]}/`;
  }
  const singleMonthSlash = /^(\d{2})[/\-.](\d)[/\-.]$/.exec(nextRaw);
  if (singleMonthSlash) {
    return `${singleMonthSlash[1]}/0${singleMonthSlash[2]}/`;
  }

  const digits = nextRaw.replace(/\D/g, '').slice(0, 8);
  const isGrowing = nextRaw.length > prevText.length;

  if (digits.length === 0) return '';
  if (digits.length <= 2) {
    return digits.length === 2 && isGrowing ? `${digits}/` : digits;
  }
  if (digits.length <= 4) {
    const base = `${digits.slice(0, 2)}/${digits.slice(2)}`;
    return digits.length === 4 && isGrowing ? `${base}/` : base;
  }
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4, 8)}`;
}

export const DateInputField: React.FC<DateInputFieldProps> = ({
  id,
  value,
  onChange,
  label,
  required = false,
  accentColor = 'emerald',
}) => {
  const [text, setText] = useState<string>(() => isoToDisplay(value));
  const [isFocused, setIsFocused] = useState(false);
  const [formatError, setFormatError] = useState(false);

  useEffect(() => {
    if (isValidIsoDate(value)) {
      const display = isoToDisplay(value);
      setText((prev) => {
        if (!isFocused || parseFlexibleDate(prev, true) !== value) {
          return display;
        }
        return prev;
      });
      setFormatError(false);
    } else if (!isFocused && value === '') {
      setText('');
    }
  }, [value, isFocused]);

  const handleTextChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextRaw = e.target.value;

    // Support pasting ISO format YYYY-MM-DD directly
    if (isValidIsoDate(nextRaw.trim())) {
      const iso = nextRaw.trim();
      setText(isoToDisplay(iso));
      setFormatError(false);
      onChange(iso);
      return;
    }

    const isDeleting = nextRaw.length < text.length;
    const nextFormatted = isDeleting
      ? nextRaw.replace(/[^\d/]/g, '').slice(0, 10)
      : formatForwardDateTyping(nextRaw, text);

    setText(nextFormatted);

    if (!nextFormatted.trim()) {
      setFormatError(false);
      onChange('');
      return;
    }

    const digitsCount = nextFormatted.replace(/\D/g, '').length;
    if (digitsCount === 8) {
      const parsed = parseFlexibleDate(nextFormatted, false);
      if (parsed) {
        setFormatError(false);
        onChange(parsed);
      } else {
        setFormatError(true);
        onChange('');
      }
    } else {
      setFormatError(false);
      onChange('');
    }
  };

  const handleBlur = () => {
    setIsFocused(false);
    const trimmed = text.trim();
    if (!trimmed) {
      setFormatError(false);
      onChange('');
      return;
    }

    const parsed = parseFlexibleDate(trimmed, true);
    if (parsed) {
      setText(isoToDisplay(parsed));
      setFormatError(false);
      onChange(parsed);
    } else {
      setFormatError(true);
      onChange('');
    }
  };

  const handleNativePickerChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const iso = e.target.value;
    if (isValidIsoDate(iso)) {
      setText(isoToDisplay(iso));
      setFormatError(false);
      onChange(iso);
    }
  };

  const handleQuickSelect = (offsetDays: number) => {
    const iso = getLocalIsoDate(offsetDays);
    setText(isoToDisplay(iso));
    setFormatError(false);
    onChange(iso);
  };

  const todayIso = getLocalIsoDate(0);
  const yesterdayIso = getLocalIsoDate(-1);
  const twoDaysAgoIso = getLocalIsoDate(-2);

  const ringClass =
    accentColor === 'amber'
      ? 'focus-within:border-amber-500 focus-within:ring-amber-500/20'
      : 'focus-within:border-emerald-600 focus-within:ring-emerald-500/20';

  const activeChipClass =
    accentColor === 'amber'
      ? 'bg-amber-100 text-amber-800 border-amber-300'
      : 'bg-emerald-100 text-emerald-800 border-emerald-300';

  const weekdayText = isValidIsoDate(value) ? getWeekdayLabel(value) : '';

  return (
    <div className="space-y-1.5">
      {label && (
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor={id}
            className="block text-xs font-bold text-slate-700 uppercase tracking-wide"
          >
            {label} {required && <span className="text-rose-500">*</span>}
          </label>
          {weekdayText && !formatError && (
            <span className="text-[11px] font-semibold text-slate-500">
              {weekdayText}
            </span>
          )}
        </div>
      )}

      <div
        className={`relative flex items-center bg-slate-50 border rounded-xl transition-all focus-within:bg-white focus-within:ring-2 ${
          formatError
            ? 'border-rose-400 focus-within:border-rose-500 focus-within:ring-rose-500/20'
            : `border-slate-300 ${ringClass}`
        }`}
      >
        <input
          id={id}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          value={text}
          onFocus={() => setIsFocused(true)}
          onBlur={handleBlur}
          onChange={handleTextChange}
          placeholder="DD/MM/YYYY (VD: 13/12/2026)"
          maxLength={10}
          className="flex-1 min-w-0 pl-3.5 pr-2 py-2.5 bg-transparent font-mono font-semibold text-slate-900 placeholder:font-sans placeholder:font-normal placeholder:text-slate-400 text-sm outline-none"
        />

        {/* Nút mở lịch native (tương thích 100% iOS Safari / PWA) */}
        <div
          className="relative flex items-center justify-center w-10 h-9 mr-1 rounded-lg hover:bg-slate-200/70 active:bg-slate-200 transition-colors shrink-0"
          title="Chọn nhanh từ lịch"
        >
          <Calendar className="w-4 h-4 text-slate-500 pointer-events-none" />
          <input
            type="date"
            value={isValidIsoDate(value) ? value : ''}
            onChange={handleNativePickerChange}
            aria-label="Chọn ngày từ lịch"
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
          />
        </div>
      </div>

      {formatError ? (
        <p className="text-[11px] font-semibold text-rose-600">
          Ngày chưa hợp lệ — nhập theo dạng DD/MM/YYYY (VD: 13/12/2026) hoặc bấm icon lịch.
        </p>
      ) : (
        <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
          <button
            type="button"
            onClick={() => handleQuickSelect(0)}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${
              value === todayIso
                ? activeChipClass
                : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
            }`}
          >
            Hôm nay
          </button>
          <button
            type="button"
            onClick={() => handleQuickSelect(-1)}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${
              value === yesterdayIso
                ? activeChipClass
                : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
            }`}
          >
            Hôm qua
          </button>
          <button
            type="button"
            onClick={() => handleQuickSelect(-2)}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${
              value === twoDaysAgoIso
                ? activeChipClass
                : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
            }`}
          >
            Hôm kia
          </button>
        </div>
      )}
    </div>
  );
};
