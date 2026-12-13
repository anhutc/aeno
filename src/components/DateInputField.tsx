import React, { useState, useEffect, useRef } from 'react';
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

function parsePastedDate(raw: string): { day: string; month: string; year: string; iso: string } | null {
  const clean = raw.trim();
  if (!clean) return null;

  if (isValidIsoDate(clean)) {
    const [y, m, d] = clean.split('-');
    return { day: d, month: m, year: y, iso: clean };
  }

  const sepMatch = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/.exec(clean);
  if (sepMatch) {
    const day = Number(sepMatch[1]);
    const month = Number(sepMatch[2]);
    const year = sepMatch[3].length === 2 ? 2000 + Number(sepMatch[3]) : Number(sepMatch[3]);
    const iso = buildIsoIfValid(day, month, year);
    if (iso) {
      return {
        day: String(day).padStart(2, '0'),
        month: String(month).padStart(2, '0'),
        year: String(year),
        iso,
      };
    }
  }

  const digits = clean.replace(/\D/g, '');
  if (digits.length === 8) {
    const day = Number(digits.slice(0, 2));
    const month = Number(digits.slice(2, 4));
    const year = Number(digits.slice(4, 8));
    const iso = buildIsoIfValid(day, month, year);
    if (iso) {
      return {
        day: String(day).padStart(2, '0'),
        month: String(month).padStart(2, '0'),
        year: String(year),
        iso,
      };
    }
  }

  return null;
}

function splitIso(iso: string): { day: string; month: string; year: string } {
  if (!isValidIsoDate(iso)) {
    return { day: '', month: '', year: '' };
  }
  const [year, month, day] = iso.split('-');
  return { day, month, year };
}

function extractInsertedDigit(prev: string, nextDigits: string, nativeData?: string | null): string {
  if (nativeData && /^\d$/.test(nativeData)) {
    return nativeData;
  }
  let i = 0;
  while (i < prev.length && i < nextDigits.length && prev[i] === nextDigits[i]) {
    i++;
  }
  return nextDigits[i] || nextDigits[nextDigits.length - 1] || '';
}

export const DateInputField: React.FC<DateInputFieldProps> = ({
  id,
  value,
  onChange,
  label,
  required = false,
  accentColor = 'emerald',
}) => {
  const initialParts = splitIso(value);
  const [day, setDay] = useState<string>(initialParts.day);
  const [month, setMonth] = useState<string>(initialParts.month);
  const [year, setYear] = useState<string>(initialParts.year);

  // Refs đồng bộ giá trị tức thì để onBlur khi focusField() chạy đồng bộ không đọc phải state cũ
  const dayValRef = useRef<string>(initialParts.day);
  const monthValRef = useRef<string>(initialParts.month);
  const yearValRef = useRef<string>(initialParts.year);

  const dayRef = useRef<HTMLInputElement | null>(null);
  const monthRef = useRef<HTMLInputElement | null>(null);
  const yearRef = useRef<HTMLInputElement | null>(null);

  // Ghi nhớ giá trị gần nhất chính component này emit để không ghi đè các ô đang sửa dở
  const lastEmittedIsoRef = useRef<string>(value);
  const focusSelectRef = useRef<HTMLInputElement | null>(null);
  const nextFocusModeRef = useRef<'select' | 'end'>('select');
  const [focusedSegment, setFocusedSegment] = useState<'day' | 'month' | 'year' | null>(null);

  const emitFromParts = (nextDay: string, nextMonth: string, nextYear: string) => {
    const normalizedYear = nextYear.length === 4 ? Number(nextYear) : NaN;
    if (nextDay && nextMonth && !Number.isNaN(normalizedYear)) {
      const iso = buildIsoIfValid(Number(nextDay), Number(nextMonth), normalizedYear);
      if (iso) {
        lastEmittedIsoRef.current = iso;
        onChange(iso);
        return;
      }
    }
    if (lastEmittedIsoRef.current !== '') {
      lastEmittedIsoRef.current = '';
      onChange('');
    }
  };

  const updateParts = (patch: { day?: string; month?: string; year?: string }) => {
    const nextDay = patch.day !== undefined ? patch.day : dayValRef.current;
    const nextMonth = patch.month !== undefined ? patch.month : monthValRef.current;
    const nextYear = patch.year !== undefined ? patch.year : yearValRef.current;

    if (patch.day !== undefined) {
      dayValRef.current = nextDay;
      setDay(nextDay);
    }
    if (patch.month !== undefined) {
      monthValRef.current = nextMonth;
      setMonth(nextMonth);
    }
    if (patch.year !== undefined) {
      yearValRef.current = nextYear;
      setYear(nextYear);
    }

    emitFromParts(nextDay, nextMonth, nextYear);
  };

  useEffect(() => {
    if (value === lastEmittedIsoRef.current) return;
    lastEmittedIsoRef.current = value;

    if (isValidIsoDate(value)) {
      const parts = splitIso(value);
      dayValRef.current = parts.day;
      monthValRef.current = parts.month;
      yearValRef.current = parts.year;
      setDay(parts.day);
      setMonth(parts.month);
      setYear(parts.year);
    } else if (value === '') {
      dayValRef.current = '';
      monthValRef.current = '';
      yearValRef.current = '';
      setDay('');
      setMonth('');
      setYear('');
    }
  }, [value]);

  const applySelection = (el: HTMLInputElement, mode: 'select' | 'end') => {
    try {
      const len = el.value.length;
      if (mode === 'select' && len > 0) {
        el.setSelectionRange(0, len);
      } else {
        el.setSelectionRange(len, len);
      }
    } catch {
      // Ignore selection errors on unsupported inputs
    }
  };

  const focusField = (
    ref: React.RefObject<HTMLInputElement | null>,
    mode: 'select' | 'end'
  ) => {
    nextFocusModeRef.current = mode;
    const el = ref.current;
    if (!el) return;
    el.focus();
    applySelection(el, mode);
    requestAnimationFrame(() => {
      if (document.activeElement === el) {
        applySelection(el, mode);
      }
    });
  };

  const handleSegmentFocus = (
    segment: 'day' | 'month' | 'year',
    e: React.FocusEvent<HTMLInputElement>
  ) => {
    setFocusedSegment(segment);
    const input = e.currentTarget;
    const mode = nextFocusModeRef.current;
    nextFocusModeRef.current = 'select';

    if (mode === 'end') {
      focusSelectRef.current = null;
      applySelection(input, 'end');
      requestAnimationFrame(() => {
        if (document.activeElement === input) {
          applySelection(input, 'end');
        }
      });
      return;
    }

    focusSelectRef.current = input;
    applySelection(input, 'select');
    requestAnimationFrame(() => {
      if (document.activeElement === input && input.value.length > 0) {
        applySelection(input, 'select');
      }
    });
  };

  const handleSegmentMouseUp = (e: React.MouseEvent<HTMLInputElement>) => {
    if (focusSelectRef.current === e.currentTarget) {
      e.preventDefault();
      focusSelectRef.current = null;
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text');
    const parsed = parsePastedDate(pasted);
    if (!parsed) return;
    e.preventDefault();
    dayValRef.current = parsed.day;
    monthValRef.current = parsed.month;
    yearValRef.current = parsed.year;
    setDay(parsed.day);
    setMonth(parsed.month);
    setYear(parsed.year);
    lastEmittedIsoRef.current = parsed.iso;
    onChange(parsed.iso);
    focusField(yearRef, 'end');
  };

  const handleDayChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    const prevDay = dayValRef.current;
    const nativeData = (e.nativeEvent as InputEvent | undefined)?.data ?? null;

    // Nếu người dùng gõ dấu ngăn cách (/ . -) khi có 1 hoặc 2 chữ số (VD: "9/" -> "09", "13/" -> sang Tháng)
    if (/^\d{1,2}[/\-.]$/.test(raw)) {
      const onlyDigits = raw.replace(/\D/g, '');
      const padded = onlyDigits.length === 1 ? `0${onlyDigits}` : onlyDigits;
      updateParts({ day: padded });
      focusField(monthRef, 'select');
      return;
    }

    const digits = raw.replace(/\D/g, '');
    const isGrowing = digits.length > prevDay.length;

    // Nếu ô Ngày đã đủ 2 số (VD: "13") và chưa được bôi đen hết mà người dùng gõ thêm 1 số mới -> thay bằng số mới đó
    if (prevDay.length === 2 && digits.length === 3) {
      const typedDigit = extractInsertedDigit(prevDay, digits, nativeData);
      if (typedDigit) {
        updateParts({ day: typedDigit });
        return;
      }
    }

    // Nhập nối tiếp: nếu ô Ngày đang có "4".."9" và gõ thêm chữ số thứ 2 (VD: "9" + "1" -> 09 và sang Tháng với "1")
    if (isGrowing && prevDay.length === 1 && Number(prevDay) >= 4 && digits.length >= 2) {
      const paddedDay = `0${prevDay}`;
      const spillDigit = digits[digits.length - 1];
      updateParts({ day: paddedDay, month: spillDigit });
      focusField(monthRef, 'end');
      return;
    }

    const nextDay = digits.slice(0, 2);
    updateParts({ day: nextDay });

    if (isGrowing && nextDay.length === 2) {
      focusField(monthRef, 'select');
    }
  };

  const handleMonthChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    const prevMonth = monthValRef.current;
    const nativeData = (e.nativeEvent as InputEvent | undefined)?.data ?? null;

    if (/^\d{1,2}[/\-.]$/.test(raw)) {
      const onlyDigits = raw.replace(/\D/g, '');
      const padded = onlyDigits.length === 1 ? `0${onlyDigits}` : onlyDigits;
      updateParts({ month: padded });
      focusField(yearRef, 'select');
      return;
    }

    const digits = raw.replace(/\D/g, '');
    const isGrowing = digits.length > prevMonth.length;

    // Nếu ô Tháng đã đủ 2 số (VD: "12") và chưa được bôi đen hết -> thay bằng số mới gõ
    if (prevMonth.length === 2 && digits.length === 3) {
      const typedDigit = extractInsertedDigit(prevMonth, digits, nativeData);
      if (typedDigit) {
        updateParts({ month: typedDigit });
        return;
      }
    }

    // Nhập nối tiếp: nếu ô Tháng đang có "2".."9" và gõ thêm chữ số thứ 2 (VD: "5" + "2" -> "05" và sang Năm với "2")
    if (isGrowing && prevMonth.length === 1 && Number(prevMonth) >= 2 && digits.length >= 2) {
      const paddedMonth = `0${prevMonth}`;
      const spillDigit = digits[digits.length - 1];
      updateParts({ month: paddedMonth, year: spillDigit });
      focusField(yearRef, 'end');
      return;
    }

    const nextMonth = digits.slice(0, 2);
    updateParts({ month: nextMonth });

    if (isGrowing && nextMonth.length === 2) {
      focusField(yearRef, 'select');
    }
  };

  const handleYearChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    const prevYear = yearValRef.current;
    const nativeData = (e.nativeEvent as InputEvent | undefined)?.data ?? null;
    const digits = raw.replace(/\D/g, '');

    if (prevYear.length === 4 && digits.length === 5) {
      const typedDigit = extractInsertedDigit(prevYear, digits, nativeData);
      if (typedDigit) {
        updateParts({ year: typedDigit });
        return;
      }
    }

    const nextYear = digits.slice(0, 4);
    updateParts({ year: nextYear });
  };

  const handleDayKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const curDay = dayValRef.current;
    if (e.key === 'ArrowRight') {
      const pos = e.currentTarget.selectionStart ?? 0;
      if (pos === curDay.length) {
        e.preventDefault();
        focusField(monthRef, 'end');
      }
    } else if (e.key === '/' || e.key === '.' || e.key === '-') {
      e.preventDefault();
      if (curDay.length === 1) {
        updateParts({ day: `0${curDay}` });
      }
      focusField(monthRef, 'select');
    }
  };

  const handleMonthKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const curDay = dayValRef.current;
    const curMonth = monthValRef.current;
    const start = e.currentTarget.selectionStart ?? 0;
    const end = e.currentTarget.selectionEnd ?? 0;

    if (e.key === 'Backspace' && start === 0 && end === 0) {
      e.preventDefault();
      if (curDay.length > 0) {
        updateParts({ day: curDay.slice(0, -1) });
      }
      focusField(dayRef, 'end');
    } else if (e.key === 'ArrowLeft' && start === 0 && end === 0) {
      e.preventDefault();
      focusField(dayRef, 'end');
    } else if (e.key === 'ArrowRight' && start === curMonth.length && end === curMonth.length) {
      e.preventDefault();
      focusField(yearRef, 'end');
    } else if (e.key === '/' || e.key === '.' || e.key === '-') {
      e.preventDefault();
      if (curMonth.length === 1) {
        updateParts({ month: `0${curMonth}` });
      }
      focusField(yearRef, 'select');
    }
  };

  const handleYearKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const curMonth = monthValRef.current;
    const start = e.currentTarget.selectionStart ?? 0;
    const end = e.currentTarget.selectionEnd ?? 0;

    if (e.key === 'Backspace' && start === 0 && end === 0) {
      e.preventDefault();
      if (curMonth.length > 0) {
        updateParts({ month: curMonth.slice(0, -1) });
      }
      focusField(monthRef, 'end');
    } else if (e.key === 'ArrowLeft' && start === 0 && end === 0) {
      e.preventDefault();
      focusField(monthRef, 'end');
    }
  };

  const handleDayBlur = () => {
    setFocusedSegment((prev) => (prev === 'day' ? null : prev));
    const curDay = dayValRef.current;
    if (curDay.length === 1 && Number(curDay) >= 1) {
      updateParts({ day: `0${curDay}` });
    }
  };

  const handleMonthBlur = () => {
    setFocusedSegment((prev) => (prev === 'month' ? null : prev));
    const curMonth = monthValRef.current;
    if (curMonth.length === 1 && Number(curMonth) >= 1) {
      updateParts({ month: `0${curMonth}` });
    }
  };

  const handleYearBlur = () => {
    setFocusedSegment((prev) => (prev === 'year' ? null : prev));
    const curYear = yearValRef.current;
    if (curYear.length === 2) {
      updateParts({ year: `20${curYear}` });
    }
  };

  const handleNativePickerChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const iso = e.target.value;
    if (isValidIsoDate(iso)) {
      const parts = splitIso(iso);
      dayValRef.current = parts.day;
      monthValRef.current = parts.month;
      yearValRef.current = parts.year;
      setDay(parts.day);
      setMonth(parts.month);
      setYear(parts.year);
      lastEmittedIsoRef.current = iso;
      onChange(iso);
    }
  };

  const handleQuickSelect = (offsetDays: number) => {
    const iso = getLocalIsoDate(offsetDays);
    const parts = splitIso(iso);
    dayValRef.current = parts.day;
    monthValRef.current = parts.month;
    yearValRef.current = parts.year;
    setDay(parts.day);
    setMonth(parts.month);
    setYear(parts.year);
    lastEmittedIsoRef.current = iso;
    onChange(iso);
  };

  const dayInvalid =
    (day.length === 2 && (Number(day) < 1 || Number(day) > 31)) ||
    (day === '0' && focusedSegment !== 'day');
  const monthInvalid =
    (month.length === 2 && (Number(month) < 1 || Number(month) > 12)) ||
    (month === '0' && focusedSegment !== 'month');
  const yearInvalid =
    year.length === 4 && (Number(year) < 1900 || Number(year) > 2100);

  const allFilled = day.length > 0 && month.length > 0 && year.length === 4;
  const calendarInvalid =
    allFilled &&
    !dayInvalid &&
    !monthInvalid &&
    !yearInvalid &&
    !buildIsoIfValid(Number(day), Number(month), Number(year));

  const hasError = dayInvalid || monthInvalid || yearInvalid || calendarInvalid;

  const todayIso = getLocalIsoDate(0);
  const yesterdayIso = getLocalIsoDate(-1);
  const twoDaysAgoIso = getLocalIsoDate(-2);

  const focusBoxClass =
    accentColor === 'amber'
      ? 'focus:border-amber-500 focus:ring-amber-500/20'
      : 'focus:border-emerald-600 focus:ring-emerald-500/20';

  const activeChipClass =
    accentColor === 'amber'
      ? 'bg-amber-100 text-amber-800 border-amber-300'
      : 'bg-emerald-100 text-emerald-800 border-emerald-300';

  const weekdayText = isValidIsoDate(value) ? getWeekdayLabel(value) : '';

  const getSegmentClass = (isInvalid: boolean) =>
    `w-full px-1.5 py-2.5 bg-slate-50 border rounded-xl text-center font-mono font-bold text-slate-900 placeholder:font-sans placeholder:font-medium placeholder:text-slate-400 text-sm outline-none transition-all focus:bg-white focus:ring-2 ${
      isInvalid
        ? 'border-rose-400 focus:border-rose-500 focus:ring-rose-500/20 text-rose-700'
        : `border-slate-300 ${focusBoxClass}`
    }`;

  const dayInputId = id || 'date-day-input';

  return (
    <div className="space-y-1.5">
      {label && (
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor={dayInputId}
            className="block text-xs font-bold text-slate-700 uppercase tracking-wide"
          >
            {label} {required && <span className="text-rose-500">*</span>}
          </label>
          {weekdayText && !hasError && (
            <span className="text-[11px] font-semibold text-slate-500">
              {weekdayText}
            </span>
          )}
        </div>
      )}

      <div className="flex items-center gap-1.5">
        <div className="flex-1 min-w-[54px]">
          <input
            ref={dayRef}
            id={dayInputId}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            enterKeyHint="next"
            autoComplete="off"
            value={day}
            onFocus={(e) => handleSegmentFocus('day', e)}
            onMouseUp={handleSegmentMouseUp}
            onBlur={handleDayBlur}
            onChange={handleDayChange}
            onKeyDown={handleDayKeyDown}
            onPaste={handlePaste}
            placeholder="Ngày"
            aria-label="Ngày"
            maxLength={3}
            className={getSegmentClass(dayInvalid || calendarInvalid)}
          />
        </div>

        <span className="text-slate-400 font-bold text-sm select-none">/</span>

        <div className="flex-1 min-w-[54px]">
          <input
            ref={monthRef}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            enterKeyHint="next"
            autoComplete="off"
            value={month}
            onFocus={(e) => handleSegmentFocus('month', e)}
            onMouseUp={handleSegmentMouseUp}
            onBlur={handleMonthBlur}
            onChange={handleMonthChange}
            onKeyDown={handleMonthKeyDown}
            onPaste={handlePaste}
            placeholder="Tháng"
            aria-label="Tháng"
            maxLength={3}
            className={getSegmentClass(monthInvalid || calendarInvalid)}
          />
        </div>

        <span className="text-slate-400 font-bold text-sm select-none">/</span>

        <div className="flex-[1.3] min-w-[70px]">
          <input
            ref={yearRef}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            enterKeyHint="done"
            autoComplete="off"
            value={year}
            onFocus={(e) => handleSegmentFocus('year', e)}
            onMouseUp={handleSegmentMouseUp}
            onBlur={handleYearBlur}
            onChange={handleYearChange}
            onKeyDown={handleYearKeyDown}
            onPaste={handlePaste}
            placeholder="Năm"
            aria-label="Năm"
            maxLength={4}
            className={getSegmentClass(yearInvalid || calendarInvalid)}
          />
        </div>

        {/* Nút mở lịch native (tương thích 100% iOS Safari / PWA) */}
        <div
          className="relative flex items-center justify-center w-10 h-[42px] bg-slate-50 border border-slate-300 rounded-xl hover:bg-slate-100 active:bg-slate-200 transition-colors shrink-0"
          title="Chọn nhanh từ lịch"
        >
          <Calendar className="w-4 h-4 text-slate-600 pointer-events-none" />
          <input
            type="date"
            value={isValidIsoDate(value) ? value : ''}
            onChange={handleNativePickerChange}
            aria-label="Chọn ngày từ lịch"
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
          />
        </div>
      </div>

      {hasError ? (
        <p className="text-[11px] font-semibold text-rose-600">
          {dayInvalid
            ? 'Ngày phải từ 01 đến 31.'
            : monthInvalid
              ? 'Tháng phải từ 01 đến 12.'
              : yearInvalid
                ? 'Năm không hợp lệ (1900 - 2100).'
                : `Ngày ${day.padStart(2, '0')}/${month.padStart(2, '0')}/${year} không tồn tại trong lịch.`}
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
