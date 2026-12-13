/**
 * ============================================================================
 * GHI CHÚ CHỈNH SỬA / CHANGELOG:
 * - Xóa số điện thoại người nợ: Bỏ trường SĐT trong form thêm nhanh con nợ khi chia hóa đơn.
 * - Loại bỏ hiển thị SĐT trong danh sách chọn người tham gia chia tiền và người trả hộ.
 * - Tinh gọn giao diện form thêm người mới: Chỉ gồm Tên, Pass tra cứu và Ghi chú.
 * ============================================================================
 */

import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence, useDragControls } from 'motion/react';
import {
  X,
  Users,
  Sparkles,
  Calendar,
  Rocket,
  UserPlus,
  Dices,
  Eye,
  EyeOff,
  Check,
  User,
  KeyRound,
  FileText,
  Upload,
  Trash2,
  Loader2,
  Minus,
  Plus,
} from 'lucide-react';
import { Debtor, PartySplit, Transaction, AppSettings } from '../types';
import { formatVND } from '../utils/vietqr';
import { generateRandomPin as createAlphanumericPin } from '../utils/pinGenerator';
import { ThousandAmountInput } from './ThousandAmountInput';
import { uploadBillImage, resolveBillImageFallback } from '../utils/imageUploader';
import { cleanStorageIfQuotaBloated } from '../utils/storage';
import { useModalScrollLock } from '../hooks/useModalScrollLock';

interface SplitBillModalProps {
  isOpen: boolean;
  onClose: () => void;
  debtors: Debtor[];
  onConfirmSplit: (
    party: Omit<PartySplit, 'id' | 'createdAt'>,
    transactions: Omit<Transaction, 'id' | 'createdAt'>[]
  ) => Promise<void> | void;
  onUpdateSplit?: (
    partyId: string,
    party: Omit<PartySplit, 'id' | 'createdAt'>,
    transactions: Omit<Transaction, 'id' | 'createdAt'>[]
  ) => Promise<void> | void;
  initialParty?: PartySplit | null;
  existingTransactions?: Transaction[];
  onSaveDebtor?: (
    debtorData: Omit<Debtor, 'id' | 'createdAt' | 'updatedAt'>,
    editId?: string
  ) => Promise<Debtor | null>;
  settings?: AppSettings;
}

export const SplitBillModal: React.FC<SplitBillModalProps> = ({
  isOpen,
  onClose,
  debtors,
  onConfirmSplit,
  onUpdateSplit,
  initialParty,
  existingTransactions = [],
  onSaveDebtor,
  settings,
}) => {
  const [name, setName] = useState('Đi ăn Lẩu Bò');
  const [date, setDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [totalAmount, setTotalAmount] = useState<number>(1200000);
  const [debtorModePeopleCount, setDebtorModePeopleCount] = useState('2');
  const [extraPeopleCount, setExtraPeopleCount] = useState(0);
  const [payerType, setPayerType] = useState<'ME' | 'DEBTOR' | 'DEBTOR_ASSIGNED'>('ME');
  const [payerDebtorId, setPayerDebtorId] = useState<string>('');
  const [selectedDebtorIds, setSelectedDebtorIds] = useState<string[]>([]);
  const [includeMe, setIncludeMe] = useState(true);
  const [payerIncluded, setPayerIncluded] = useState(true);
  const [billImage, setBillImage] = useState<string | undefined>(undefined);
  const [isUploadingImage, setIsUploadingImage] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadAbortControllerRef = useRef<AbortController | null>(null);
  const [noteInput, setNoteInput] = useState('');
  const [error, setError] = useState('');

  // Comprehensive Add Debtor form (matching standard AddDebtorModal)
  const [showAddDebtorForm, setShowAddDebtorForm] = useState(false);
  const [newDebtorName, setNewDebtorName] = useState('');
  const [newDebtorPin, setNewDebtorPin] = useState('');
  const [newDebtorNote, setNewDebtorNote] = useState('');
  const [showNewPin, setShowNewPin] = useState(true);
  const [isAddingDebtor, setIsAddingDebtor] = useState(false);
  const [addDebtorError, setAddDebtorError] = useState('');
  const [newlyCreatedDebtorIds, setNewlyCreatedDebtorIds] = useState<string[]>([]);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);
  const isAddingDebtorRef = useRef(false);

  const prevIsOpenRef = useRef(false);
  const dragControls = useDragControls();
  useModalScrollLock(isOpen);

  useEffect(() => {
    const isOpening = isOpen && !prevIsOpenRef.current;
    if (isOpening) {
      if (initialParty) {
        setName(initialParty.name || '');
        setDate(initialParty.date || new Date().toISOString().split('T')[0]);
        setTotalAmount(initialParty.totalAmount || 0);
        // Correctly restore participant count and split breakdown
        let participantCount = initialParty.totalPeopleCount;
        if (!participantCount && initialParty.totalAmount > 0 && initialParty.splitAmountPerPerson > 0) {
          const derived = Math.round(initialParty.totalAmount / initialParty.splitAmountPerPerson);
          if (derived > 0) participantCount = derived;
        }
        const restoredPayerType = initialParty.payerType || 'ME';
        const restoredIncludeMe = initialParty.includeMe !== false;
        const restoredPayerIncluded = initialParty.payerIncluded !== false;
        const restoredSelectedIds = initialParty.participantDebtorIds || [];
        const restoredPayerId = initialParty.payerDebtorId || (debtors.length > 0 ? debtors[0].id : '');

        if (restoredPayerType === 'DEBTOR') {
          setDebtorModePeopleCount(String(Math.max(1, participantCount || 2)));
          setExtraPeopleCount(0);
        } else {
          const otherCount =
            restoredPayerType === 'DEBTOR_ASSIGNED'
              ? restoredSelectedIds.filter((id) => id !== restoredPayerId).length
              : restoredSelectedIds.length;
          const knownCount =
            restoredPayerType === 'ME'
              ? (restoredIncludeMe ? 1 : 0) + otherCount
              : 1 + (restoredPayerIncluded ? 1 : 0) + otherCount;
          const restoredExtra = participantCount ? Math.max(0, participantCount - knownCount) : 0;
          setExtraPeopleCount(restoredExtra);
          setDebtorModePeopleCount(String(Math.max(2, participantCount || 2)));
        }

        setPayerType(restoredPayerType);
        setIncludeMe(restoredIncludeMe);
        setPayerIncluded(restoredPayerIncluded);
        setSelectedDebtorIds(restoredSelectedIds);
        setPayerDebtorId(restoredPayerId);
        setBillImage(initialParty.billImage);
        setNoteInput(initialParty.note || '');
      } else {
        setName('');
        setDate(new Date().toISOString().split('T')[0]);
        setTotalAmount(0);
        setDebtorModePeopleCount('2');
        setExtraPeopleCount(0);
        setPayerType('ME');
        setIncludeMe(true);
        setPayerIncluded(true);
        // Do not auto-select arbitrary debtors
        setSelectedDebtorIds([]);
        setPayerDebtorId(debtors.length > 0 ? debtors[0].id : '');
        setBillImage(undefined);
        setNoteInput('');
      }
      setError('');
      setShowAddDebtorForm(false);
      setNewlyCreatedDebtorIds([]);
      resetNewDebtorForm();
    }
    prevIsOpenRef.current = isOpen;
  }, [isOpen, debtors, initialParty]);

  const resetNewDebtorForm = () => {
    setNewDebtorName('');
    setNewDebtorNote('');
    const existingPins = debtors.map((d) => d.pin);
    setNewDebtorPin(createAlphanumericPin(existingPins, 4));
    setAddDebtorError('');
    setShowNewPin(true);
  };

  const handleGenerateNewPin = () => {
    const existingPins = debtors.map((d) => d.pin);
    setNewDebtorPin(createAlphanumericPin(existingPins, 4));
  };

  const handleToggleAddDebtor = () => {
    if (!showAddDebtorForm) {
      resetNewDebtorForm();
    }
    setShowAddDebtorForm(!showAddDebtorForm);
  };

  const handleSaveNewDebtor = async (e: React.MouseEvent) => {
    e.preventDefault();
    if (isAddingDebtorRef.current) return;

    if (!newDebtorName.trim()) {
      setAddDebtorError('Vui lòng nhập tên người nợ / bạn bè');
      return;
    }
    const cleanPin = newDebtorPin.trim();
    if (!cleanPin || cleanPin.length < 2) {
      setAddDebtorError('Mật khẩu phải có ít nhất 2 ký tự (chữ hoặc số)');
      return;
    }
    // Check duplicate PIN (case-insensitive)
    if (debtors.some((d) => d.pin.toLowerCase().trim() === cleanPin.toLowerCase().trim())) {
      setAddDebtorError('Mật khẩu này đã được dùng cho người khác. Hãy bấm "Ngẫu nhiên" để lấy mã khác!');
      return;
    }

    if (!onSaveDebtor) return;

    isAddingDebtorRef.current = true;
    setIsAddingDebtor(true);
    setAddDebtorError('');

    try {
      const created = await onSaveDebtor({
        name: newDebtorName.trim(),
        pin: cleanPin,
        note: newDebtorNote.trim() || undefined,
      });

      if (created && created.id) {
        setNewlyCreatedDebtorIds((prev) => [...prev, created.id]);
        if (payerType === 'ME') {
          // Add to selected list
          setSelectedDebtorIds((prev) => [...prev, created.id]);
        } else {
          // Set as payer
          setPayerDebtorId(created.id);
        }
        setShowAddDebtorForm(false);
        resetNewDebtorForm();
      }
    } catch (err: any) {
      setAddDebtorError(err?.message || 'Không thể tạo người mới. Vui lòng thử lại.');
    } finally {
      isAddingDebtorRef.current = false;
      setIsAddingDebtor(false);
    }
  };

  const otherSelectedIdsForAssigned =
    payerType === 'DEBTOR_ASSIGNED'
      ? selectedDebtorIds.filter((id) => id !== payerDebtorId)
      : selectedDebtorIds;

  const parsedDebtorModeCount = parseInt(debtorModePeopleCount.replace(/\D/g, ''), 10);
  const effectiveDebtorModeCount =
    Number.isFinite(parsedDebtorModeCount) && parsedDebtorModeCount >= 1
      ? Math.min(999, parsedDebtorModeCount)
      : 2;

  const knownPeopleCount =
    payerType === 'ME'
      ? (includeMe ? 1 : 0) + selectedDebtorIds.length
      : payerType === 'DEBTOR_ASSIGNED'
      ? 1 + (payerIncluded ? 1 : 0) + otherSelectedIdsForAssigned.length
      : effectiveDebtorModeCount;

  const numberOfPeople =
    payerType === 'DEBTOR'
      ? knownPeopleCount
      : knownPeopleCount + Math.max(0, extraPeopleCount);

  const rawPerPerson = numberOfPeople > 0 ? totalAmount / numberOfPeople : 0;
  const roundedToThousand = numberOfPeople > 0 ? Math.round(rawPerPerson / 1000) * 1000 : 0;
  const splitAmountPerPerson =
    rawPerPerson > 0
      ? roundedToThousand > 0
        ? roundedToThousand
        : Math.max(1, Math.round(rawPerPerson))
      : 0;
  const totalAfterSplit = splitAmountPerPerson * numberOfPeople;
  const roundingDiff = totalAmount > 0 && numberOfPeople > 0 ? totalAfterSplit - totalAmount : 0;

  const handleToggleDebtor = (id: string) => {
    if (selectedDebtorIds.includes(id)) {
      setSelectedDebtorIds(selectedDebtorIds.filter((item) => item !== id));
    } else {
      setSelectedDebtorIds([...selectedDebtorIds, id]);
    }
  };

  const handleSelectAll = () => {
    setSelectedDebtorIds(debtors.map((d) => d.id));
  };

  const handleCancelUpload = () => {
    if (uploadAbortControllerRef.current) {
      uploadAbortControllerRef.current.abort();
      uploadAbortControllerRef.current = null;
    }
    setIsUploadingImage(false);
    setError('');
  };

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      if (file.size > 40 * 1024 * 1024) {
        setError('Kích thước ảnh không vượt quá 40MB');
        return;
      }
      const controller = new AbortController();
      uploadAbortControllerRef.current = controller;
      try {
        setError('');
        setIsUploadingImage(true);
        // Automatically optimizes & downscales to crisp 1400px JPEG quality 0.80 (~150KB)
        const uploadedUrl = await uploadBillImage(file, { signal: controller.signal });
        if (!controller.signal.aborted) {
          setBillImage(uploadedUrl);
        }
      } catch (err: any) {
        if (err?.message?.includes('hủy')) {
          return;
        }
        console.error('Image upload failed:', err);
        setError(err?.message || 'Không thể tải hình ảnh này. Vui lòng thử lại.');
      } finally {
        if (uploadAbortControllerRef.current === controller) {
          uploadAbortControllerRef.current = null;
        }
        setIsUploadingImage(false);
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingRef.current) return;

    if (!name.trim()) {
      setError('Vui lòng nhập tên cuộc vui (ví dụ: Đi ăn Lẩu Bò)');
      return;
    }
    if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
      setError('Vui lòng nhập tổng tiền hóa đơn hợp lệ (> 0)');
      return;
    }
    if (payerType === 'DEBTOR') {
      if (!Number.isFinite(parsedDebtorModeCount) || parsedDebtorModeCount < 1) {
        setError('Vui lòng nhập tổng số người chia bill hợp lệ (ít nhất 1 người)');
        return;
      }
    }
    if (numberOfPeople <= 0) {
      setError('Vui lòng nhập số người tham gia (ít nhất 1 người)');
      return;
    }
    if (splitAmountPerPerson <= 0) {
      setError('Số tiền chia mỗi người phải lớn hơn 0 đ');
      return;
    }

    if (payerType === 'ME' && selectedDebtorIds.length === 0) {
      setError('Vui lòng chọn ít nhất 1 người nợ bạn trong danh sách');
      return;
    }

    if (payerType === 'DEBTOR' && !payerDebtorId) {
      setError('Vui lòng chọn người đã đứng ra thanh toán thay');
      return;
    }

    if (payerType === 'DEBTOR_ASSIGNED') {
      if (!payerDebtorId) {
        setError('Vui lòng chọn người đã đứng ra thanh toán thay');
        return;
      }
      const otherSelected = selectedDebtorIds.filter((id) => id !== payerDebtorId);
      if (otherSelected.length === 0) {
        setError('Vui lòng chọn ít nhất 1 người cùng tham gia nợ bạn (hoặc bỏ tích "Gán nợ cho tôi" nếu bạn chỉ nợ người đó 1 phần)');
        return;
      }
      const checkPayerUpfront = payerIncluded
        ? Math.max(0, totalAmount - splitAmountPerPerson)
        : totalAmount;
      if (checkPayerUpfront <= 0) {
        setError('Khoản ứng hộ của người thanh toán phải lớn hơn 0 đ để ghi nhận gán nợ.');
        return;
      }
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setError('');

    const targetPartyId = initialParty?.id || `party-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const trimmedCustomNote = noteInput.trim();
    const effectiveIncludeMe = payerType === 'ME' ? includeMe : true;
    const partyData: PartySplit = {
      id: targetPartyId,
      name: name.trim(),
      date,
      totalAmount,
      payerType,
      ...(payerType !== 'ME' && payerDebtorId ? { payerDebtorId } : {}),
      participantDebtorIds:
        payerType === 'DEBTOR'
          ? [payerDebtorId]
          : payerType === 'DEBTOR_ASSIGNED'
          ? selectedDebtorIds.filter((id) => id !== payerDebtorId)
          : selectedDebtorIds,
      includeMe: effectiveIncludeMe,
      payerIncluded: payerType === 'DEBTOR_ASSIGNED' ? payerIncluded : true,
      splitAmountPerPerson,
      totalPeopleCount: numberOfPeople,
      ...(billImage ? { billImage } : {}),
      ...(trimmedCustomNote ? { note: trimmedCustomNote } : {}),
      createdAt: initialParty?.createdAt || new Date().toISOString(),
    };

    const ownerDisplayName = settings?.ownerName || 'Tôi (Chủ sổ)';
    const participantNames: string[] = [];
    if (effectiveIncludeMe) {
      participantNames.push(ownerDisplayName);
    }
    if (payerType === 'ME') {
      selectedDebtorIds.forEach((id) => {
        const d = debtors.find((deb) => deb.id === id);
        if (d && !participantNames.includes(d.name)) participantNames.push(d.name);
      });
    } else if (payerType === 'DEBTOR') {
      const p = debtors.find((deb) => deb.id === payerDebtorId);
      if (p && !participantNames.includes(p.name)) participantNames.push(p.name);
    } else {
      // DEBTOR_ASSIGNED: Họ trả & gán nợ cho Tôi
      const p = debtors.find((deb) => deb.id === payerDebtorId);
      if (p && payerIncluded && !participantNames.includes(p.name)) participantNames.push(p.name);
      selectedDebtorIds
        .filter((id) => id !== payerDebtorId)
        .forEach((id) => {
          const d = debtors.find((deb) => deb.id === id);
          if (d && !participantNames.includes(d.name)) participantNames.push(d.name);
        });
    }
    // Tuyệt đối không sinh tên giả lập ("Bạn 1", "Bạn 2"...) khi số người chia lớn hơn số người biết tên

    const payerName = payerType === 'ME'
      ? ownerDisplayName
      : (debtors.find((deb) => deb.id === payerDebtorId)?.name || 'Người này');

    const existingTxMap = new Map(
      existingTransactions
        .filter((t) => t.partyId === targetPartyId)
        .map((t) => [t.id, t.createdAt])
    );
    const defaultTxTimestamp = initialParty?.createdAt || new Date().toISOString();

    const generatedTransactions: Transaction[] = [];
    if (payerType === 'ME') {
      // "Người nợ tôi": Each selected debtor owes Me (+)
      selectedDebtorIds.forEach((debtorId) => {
        const txId = `tx-party-${targetPartyId}-${debtorId}`;
        const baseNote = effectiveIncludeMe
          ? `Ăn Chia: ${name.trim()} (Tổng bill: ${formatVND(totalAmount)} chia ${numberOfPeople} người)`
          : `Ăn Chia (trả hộ): ${name.trim()} (Tổng bill: ${formatVND(totalAmount)} chia ${numberOfPeople} người, ${ownerDisplayName} không tham gia)`;
        generatedTransactions.push({
          id: txId,
          partyId: targetPartyId,
          debtorId,
          type: 'ADD',
          amount: splitAmountPerPerson,
          date,
          note: trimmedCustomNote ? `${baseNote} - ${trimmedCustomNote}` : baseNote,
          category: 'PARTY_SPLIT',
          partyTotalAmount: totalAmount,
          partySplitAmount: splitAmountPerPerson,
          partyTotalPeople: numberOfPeople,
          partyParticipants: participantNames,
          partyPayerName: payerName,
          partyName: name.trim(),
          partyIncludeMe: effectiveIncludeMe,
          partyPayerType: payerType,
          ...(trimmedCustomNote ? { customNote: trimmedCustomNote } : {}),
          ...(billImage ? { billImage } : {}),
          createdAt: existingTxMap.get(txId) || defaultTxTimestamp,
        });
      });
    } else if (payerType === 'DEBTOR') {
      // "Tôi nợ họ": Debtor paid upfront -> I owe debtor my share (-)
      const txId = `tx-party-${targetPartyId}-${payerDebtorId}`;
      const baseNote = `${payerName} trả tiền cuộc vui: ${name.trim()} (Tổng bill: ${formatVND(totalAmount)} chia ${numberOfPeople} người, phần của Tôi: ${formatVND(splitAmountPerPerson)})`;
      generatedTransactions.push({
        id: txId,
        partyId: targetPartyId,
        debtorId: payerDebtorId,
        type: 'SUB',
        amount: splitAmountPerPerson,
        date,
        note: trimmedCustomNote ? `${baseNote} - ${trimmedCustomNote}` : baseNote,
        category: 'PARTY_SPLIT',
        partyTotalAmount: totalAmount,
        partySplitAmount: splitAmountPerPerson,
        partyTotalPeople: numberOfPeople,
        partyParticipants: participantNames,
        partyPayerName: payerName,
        partyName: name.trim(),
        partyIncludeMe: effectiveIncludeMe,
        partyPayerType: payerType,
        ...(trimmedCustomNote ? { customNote: trimmedCustomNote } : {}),
        ...(billImage ? { billImage } : {}),
        createdAt: existingTxMap.get(txId) || defaultTxTimestamp,
      });
    } else {
      // "DEBTOR_ASSIGNED": Họ trả bill & gán nợ cho Tôi
      // 1. Tôi nợ người trả tiền số tiền họ đã thanh toán thay cho nhóm
      const payerUpfrontAmount = payerIncluded
        ? Math.max(0, totalAmount - splitAmountPerPerson)
        : totalAmount;
      const payerTxId = `tx-party-${targetPartyId}-payer-${payerDebtorId}`;

      const payerBaseNote = `${payerName} trả bill & gán nợ: ${name.trim()} (Tổng bill: ${formatVND(totalAmount)} chia ${numberOfPeople} người, ứng hộ: ${formatVND(payerUpfrontAmount)})`;
      generatedTransactions.push({
        id: payerTxId,
        partyId: targetPartyId,
        debtorId: payerDebtorId,
        type: 'SUB',
        amount: payerUpfrontAmount,
        date,
        note: trimmedCustomNote ? `${payerBaseNote} - ${trimmedCustomNote}` : payerBaseNote,
        category: 'PARTY_SPLIT',
        partyTotalAmount: totalAmount,
        partySplitAmount: splitAmountPerPerson,
        partyTotalPeople: numberOfPeople,
        partyParticipants: participantNames,
        partyPayerName: payerName,
        partyName: name.trim(),
        partyIncludeMe: effectiveIncludeMe,
        partyPayerType: payerType,
        ...(trimmedCustomNote ? { customNote: trimmedCustomNote } : {}),
        ...(billImage ? { billImage } : {}),
        createdAt: existingTxMap.get(payerTxId) || defaultTxTimestamp,
      });

      // 2. Từng người bạn được chọn nợ Tôi 1 phần để Tôi đi thu
      selectedDebtorIds
        .filter((debtorId) => debtorId !== payerDebtorId)
        .forEach((debtorId) => {
          const friendTxId = `tx-party-${targetPartyId}-${debtorId}`;
          const friendBaseNote = `Ăn Chia (gán nợ từ ${payerName}): ${name.trim()} (Tổng bill: ${formatVND(totalAmount)} chia ${numberOfPeople} người)`;
          generatedTransactions.push({
            id: friendTxId,
            partyId: targetPartyId,
            debtorId,
            type: 'ADD',
            amount: splitAmountPerPerson,
            date,
            note: trimmedCustomNote ? `${friendBaseNote} - ${trimmedCustomNote}` : friendBaseNote,
            category: 'PARTY_SPLIT',
            partyTotalAmount: totalAmount,
            partySplitAmount: splitAmountPerPerson,
            partyTotalPeople: numberOfPeople,
            partyParticipants: participantNames,
            partyPayerName: payerName,
            partyName: name.trim(),
            partyIncludeMe: effectiveIncludeMe,
            partyPayerType: payerType,
            ...(trimmedCustomNote ? { customNote: trimmedCustomNote } : {}),
            ...(billImage ? { billImage } : {}),
            createdAt: existingTxMap.get(friendTxId) || defaultTxTimestamp,
          });
        });
    }

    try {
      if (initialParty && onUpdateSplit) {
        await onUpdateSplit(targetPartyId, partyData, generatedTransactions);
      } else {
        await onConfirmSplit(partyData, generatedTransactions);
      }
      onClose();
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg.toLowerCase().includes('quota') || msg.toLowerCase().includes('exceeded')) {
        cleanStorageIfQuotaBloated();
        setError('Bộ nhớ tạm đã đầy và hệ thống đã tự động dọn dẹp. Bạn hãy thử bấm Tạo / Cập Nhật lại lần nữa nhé!');
      } else {
        setError(msg || 'Có lỗi xảy ra khi lưu cuộc chia tiền');
      }
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const payerDebtor = debtors.find((d) => d.id === payerDebtorId);

  const renderAddDebtorForm = () => (
    <div className="p-3.5 sm:p-4 bg-amber-50/70 border border-amber-200/90 rounded-2xl space-y-3 animate-in fade-in shadow-2xs">
      <div className="flex items-center justify-between text-xs">
        <span className="font-bold text-slate-900 uppercase flex items-center gap-1.5 tracking-wider">
          <UserPlus className="w-4 h-4 text-amber-600" />
          Thêm Danh Bạ Mới:
        </span>
        <button
          type="button"
          onClick={() => setShowAddDebtorForm(false)}
          className="text-slate-400 hover:text-slate-700 p-1 cursor-pointer"
          title="Đóng form thêm người"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {addDebtorError && (
        <div className="p-2.5 bg-rose-50 text-rose-700 border border-rose-200 rounded-xl text-xs font-semibold">
          {addDebtorError}
        </div>
      )}

      <div className="space-y-2.5">
        <div>
          <label className="block text-xs font-bold text-slate-700 mb-1.5 flex items-center gap-1.5">
            <User className="w-3.5 h-3.5 text-amber-600" />
            <span>Tên</span>
            <span className="text-rose-500 font-bold">*</span>
          </label>
          <div className="relative flex items-center bg-white rounded-xl border border-slate-200/90 shadow-2xs hover:border-slate-300 focus-within:border-amber-500 focus-within:ring-4 focus-within:ring-amber-500/10 transition-all">
            <input
              type="text"
              value={newDebtorName}
              onChange={(e) => setNewDebtorName(e.target.value)}
              placeholder="Ví dụ: Nguyễn Văn Nam, Bạn Tuấn..."
              className="w-full px-3.5 py-2.5 bg-transparent text-slate-900 font-semibold placeholder:text-slate-400 outline-none text-xs sm:text-sm"
            />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div>
          <div className="flex items-center justify-between mb-1.5">
            <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
              <KeyRound className="w-3.5 h-3.5 text-amber-600" />
              <span>Mật Khẩu</span>
              <span className="text-rose-500 font-bold">*</span>
            </label>
            <button
              type="button"
              onClick={handleGenerateNewPin}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-white hover:bg-amber-50 active:scale-95 text-amber-700 font-bold text-[11px] rounded-lg border border-amber-200 transition-all cursor-pointer shadow-2xs"
              title="Tạo ngẫu nhiên mật khẩu dễ nhớ"
            >
              <Dices className="w-3.5 h-3.5 text-amber-600" />
              <span>Ngẫu nhiên</span>
            </button>
          </div>
          <div className="relative flex items-center bg-white rounded-xl border border-slate-200/90 shadow-2xs hover:border-slate-300 focus-within:border-amber-500 focus-within:ring-4 focus-within:ring-amber-500/10 transition-all">
            <input
              type={showNewPin ? 'text' : 'password'}
              value={newDebtorPin}
              onChange={(e) => setNewDebtorPin(e.target.value)}
              placeholder="Ví dụ: nam123 hoặc 1234"
              className="w-full pl-3.5 pr-10 py-2.5 bg-transparent font-mono font-bold tracking-wider text-slate-900 placeholder:text-slate-400 text-xs sm:text-sm outline-none"
            />
            <button
              type="button"
              onClick={() => setShowNewPin(!showNewPin)}
              className="absolute right-2.5 text-slate-400 hover:text-slate-600 p-1 cursor-pointer"
              title={showNewPin ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
            >
              {showNewPin ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4 text-amber-600" />}
            </button>
          </div>
        </div>

        <div>
          <label className="block text-xs font-bold text-slate-700 mb-1.5 flex items-center gap-1.5">
            <FileText className="w-3.5 h-3.5 text-slate-400" />
            <span>Ghi Chú</span>
            <span className="text-slate-400 font-normal">(Tùy chọn)</span>
          </label>
          <div className="relative flex items-center bg-white rounded-xl border border-slate-200/90 shadow-2xs hover:border-slate-300 focus-within:border-amber-500 focus-within:ring-4 focus-within:ring-amber-500/10 transition-all">
            <input
              type="text"
              value={newDebtorNote}
              onChange={(e) => setNewDebtorNote(e.target.value)}
              placeholder="Bạn cấp 3 / Đồng nghiệp / Nhóm đá banh..."
              className="w-full px-3.5 py-2.5 bg-transparent text-slate-900 font-medium placeholder:text-slate-400 text-xs sm:text-sm outline-none"
            />
          </div>
        </div>
      </div>

      <div className="flex items-start gap-2 p-2.5 bg-white/90 rounded-xl border border-amber-100 text-[11px] text-amber-800 font-medium">
        <Sparkles className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
        <span>Mật khẩu riêng để người này tự đăng nhập và xem sao kê.</span>
      </div>

      <div className="flex items-center justify-end gap-2 pt-1 border-t border-amber-200/60">
        <button
          type="button"
          onClick={() => setShowAddDebtorForm(false)}
          className="px-3 py-1.5 text-xs text-slate-600 hover:text-slate-900 font-semibold cursor-pointer whitespace-nowrap"
        >
          Hủy
        </button>
        <button
          type="button"
          onClick={handleSaveNewDebtor}
          disabled={isAddingDebtor || !newDebtorName.trim()}
          className="px-3.5 py-1.5 bg-gradient-to-r from-amber-600 to-teal-600 hover:from-amber-700 hover:to-teal-700 active:from-amber-800 active:to-teal-800 text-white rounded-xl text-xs font-bold shadow-2xs transition-all disabled:opacity-50 flex items-center gap-1.5 cursor-pointer shrink-0"
        >
          <Check className="w-3.5 h-3.5" />
          <span>{isAddingDebtor ? 'Đang thêm...' : 'Lưu & Chọn Ngay'}</span>
        </button>
      </div>
    </div>
  );

  return typeof document !== 'undefined'
    ? createPortal(
        <AnimatePresence>
          {isOpen && (
            <div
              id="split-bill-modal-backdrop"
              className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center p-0 sm:p-4 overflow-hidden overscroll-none pointer-events-none"
            >
              <div
                aria-hidden="true"
                data-modal-scrim="true"
                onClick={onClose}
                className="absolute inset-0 bg-slate-900/35 backdrop-blur-xs touch-none pointer-events-auto"
              />
              <motion.div
                id="split-bill-modal-card"
                drag="y"
                dragControls={dragControls}
                dragListener={false}
                dragConstraints={{ top: 0, bottom: 0 }}
                dragElastic={{ top: 0, bottom: 0.45 }}
                onDragEnd={(_e, info) => {
                  if (info.offset.y > 100 || info.velocity.y > 350) {
                    onClose();
                  }
                }}
                initial={{ opacity: 0, scale: 0.96, y: 20 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: 20 }}
                transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                className="relative z-10 pointer-events-auto bg-white w-full sm:max-w-lg rounded-t-[32px] sm:rounded-3xl shadow-2xl border border-slate-100 overflow-hidden max-h-[90dvh] sm:max-h-[90vh] flex flex-col shrink-0"
                onClick={(e) => e.stopPropagation()}
              >
            {/* Mobile Drag Pill Handle (only drag from here so inner form scrolls smoothly) */}
            <div
              onPointerDown={(e) => dragControls.start(e)}
              className="pt-3 pb-2 sm:hidden shrink-0 flex items-center justify-center cursor-grab active:cursor-grabbing touch-none"
            >
              <div className="w-10 h-1.5 bg-slate-200/90 rounded-full" />
            </div>

            {/* Header */}
            <div className="px-5 sm:px-6 pt-1 sm:pt-5 pb-4 flex items-center justify-between shrink-0 border-b border-slate-100 bg-white touch-none">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-amber-50 to-orange-50 border border-amber-100 flex items-center justify-center text-amber-600 shrink-0 shadow-xs">
                  <Sparkles className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h2 className="font-extrabold text-base sm:text-lg tracking-tight text-slate-900 leading-tight truncate">
                    {initialParty ? 'Chỉnh Sửa Cuộc Vui Chia Tiền' : 'Chia Tiền Cuộc Ăn Chơi'}
                  </h2>
                  <p className="text-xs text-slate-500 font-medium truncate mt-0.5">
                    {initialParty
                      ? 'Cập nhật thông tin & tự động tính toán lại phần chia'
                      : 'Nhập số người chia & tự động tính toán lại phần chia'}
                  </p>
                </div>
              </div>
              <button
                id="close-split-bill-btn"
                onClick={onClose}
                className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 active:scale-95 text-slate-400 hover:text-slate-700 flex items-center justify-center transition-all cursor-pointer shrink-0"
                title="Đóng"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Content */}
            <form
              onSubmit={handleSubmit}
              className="flex flex-col flex-1 min-h-0 overflow-hidden bg-slate-50/40"
            >
              <div className="p-5 sm:p-6 space-y-4 text-slate-800 text-sm overflow-y-auto overflow-x-hidden flex-1 min-h-0 overscroll-contain [-webkit-overflow-scrolling:touch]">
                {error && (
                  <div className="p-3.5 bg-rose-50 border border-rose-200/80 text-rose-700 rounded-2xl text-xs font-semibold">
                    {error}
                  </div>
                )}

          <div>
            <label className="block font-semibold mb-1 text-slate-700 text-xs uppercase tracking-wider">
              Tên cuộc vui <span className="text-red-500">(*)</span>:
            </label>
            <input
              id="input-party-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Đi ăn Lẩu Bò / Cà phê cuối tuần / Du lịch..."
              className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-300 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-amber-500 font-medium text-slate-900 transition-all text-sm"
            />
          </div>

          <div className="space-y-3">
            <div>
              <label className="block font-semibold mb-1 text-slate-700 text-xs uppercase tracking-wider">
                Ngày thực hiện:
              </label>
              <div className="relative">
                <input
                  id="input-party-date"
                  type="date"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-300 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-amber-500 font-medium text-slate-900 transition-all text-sm"
                />
                <Calendar className="w-4 h-4 text-slate-400 absolute right-3.5 top-3 pointer-events-none" />
              </div>
            </div>

            {/* Tổng tiền hóa đơn tối ưu theo đơn vị nghìn */}
            <ThousandAmountInput
              id="input-party-total"
              value={totalAmount}
              onChange={(val) => {
                setTotalAmount(val);
                setError('');
              }}
              label="Tổng tiền hóa đơn"
              required
              accentColor="amber"
              placeholder="VD: 500k, 1200k, 1.5tr..."
            />
          </div>

          {/* TRƯỜNG HỢP CHIA NHÓM: 3 TÌNH HUỐNG THANH TOÁN */}
          <div className="space-y-2">
            <label className="block font-semibold text-slate-700 text-xs uppercase tracking-wider">
              Trường Hợp Chia Nhóm:
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => {
                  setPayerType('ME');
                  setIncludeMe(true);
                }}
                className={`p-3 rounded-2xl border text-left transition-all cursor-pointer flex flex-col justify-between gap-1 ${
                  payerType === 'ME' && includeMe
                    ? 'bg-amber-50 border-amber-500 text-amber-950 ring-2 ring-amber-500/20 shadow-xs'
                    : 'bg-white border-slate-200 hover:border-slate-300 text-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="font-bold text-xs uppercase tracking-wide leading-tight">
                    👑 Tôi trả &amp; tham gia
                  </span>
                  {payerType === 'ME' && includeMe && <Check className="w-4 h-4 text-amber-600 shrink-0" />}
                </div>
                <span className="text-[11px] text-slate-500 leading-snug">
                  Tôi ứng tiền &amp; cùng chia bill
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setPayerType('ME');
                  setIncludeMe(false);
                }}
                className={`p-3 rounded-2xl border text-left transition-all cursor-pointer flex flex-col justify-between gap-1 ${
                  payerType === 'ME' && !includeMe
                    ? 'bg-emerald-50 border-emerald-500 text-emerald-950 ring-2 ring-emerald-500/20 shadow-xs'
                    : 'bg-white border-slate-200 hover:border-slate-300 text-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="font-bold text-xs uppercase tracking-wide leading-tight">
                    💸 Tôi trả hộ nhóm
                  </span>
                  {payerType === 'ME' && !includeMe && <Check className="w-4 h-4 text-emerald-600 shrink-0" />}
                </div>
                <span className="text-[11px] text-slate-500 leading-snug">
                  Tôi không tham gia nhưng trả tiền
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setIncludeMe(true);
                  if (payerType === 'ME') {
                    setPayerType('DEBTOR');
                  }
                }}
                className={`p-3 rounded-2xl border text-left transition-all cursor-pointer flex flex-col justify-between gap-1 ${
                  payerType !== 'ME'
                    ? 'bg-rose-50 border-rose-500 text-rose-950 ring-2 ring-rose-500/20 shadow-xs'
                    : 'bg-white border-slate-200 hover:border-slate-300 text-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="font-bold text-xs uppercase tracking-wide leading-tight">
                    🤝 Bạn bè thanh toán
                  </span>
                  {payerType !== 'ME' && <Check className="w-4 h-4 text-rose-600 shrink-0" />}
                </div>
                <span className="text-[11px] text-slate-500 leading-snug">
                  Họ trả trước, tôi nợ hoặc thu hộ
                </span>
              </button>
            </div>
          </div>

          {/* TRƯỜNG HỢP 1 & 2: TÔI TRẢ TIỀN (CÓ THAM GIA HOẶC TRẢ HỘ KHÔNG THAM GIA) */}
          {payerType === 'ME' && (
            <div className="space-y-2.5">
              {!includeMe && (
                <div className="p-2.5 bg-emerald-50/90 border border-emerald-200 rounded-xl text-xs text-emerald-900 flex items-start gap-2">
                  <Sparkles className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                  <div className="leading-snug">
                    <strong className="font-bold">Chế độ trả hộ (Tôi không tham gia):</strong> Hệ thống tự chia đều theo số người tham gia bạn chọn bên dưới. Phần của bạn là{' '}
                    <strong className="font-mono text-emerald-700">0 đ</strong>.
                  </div>
                </div>
              )}

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 sm:gap-2">
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <label className="font-bold text-slate-800 text-xs uppercase tracking-wider truncate">
                    {includeMe ? 'Người nợ tôi' : 'Người tham gia nợ tôi'} ({selectedDebtorIds.length}/{debtors.length})
                  </label>
                  <button
                    type="button"
                    onClick={handleToggleAddDebtor}
                    className="sm:hidden text-amber-800 hover:text-amber-950 bg-amber-100/90 hover:bg-amber-200 px-2.5 py-1 rounded-lg border border-amber-300 font-bold text-xs inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 shadow-2xs"
                  >
                    <UserPlus className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    <span>{showAddDebtorForm ? 'Đóng' : 'Thêm mới'}</span>
                  </button>
                </div>

                <div className="flex items-center justify-between sm:justify-end gap-2 text-xs">
                  <div className="flex items-center gap-1.5 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={handleSelectAll}
                      className="text-amber-800 hover:text-amber-950 font-bold cursor-pointer whitespace-nowrap px-2 py-0.5 rounded-lg bg-amber-100/80 hover:bg-amber-200 border border-amber-300 active:bg-amber-300 transition-colors shadow-2xs"
                    >
                      Chọn tất cả ({debtors.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedDebtorIds([])}
                      className="text-slate-500 hover:text-slate-800 font-semibold cursor-pointer whitespace-nowrap px-2 py-0.5 rounded-lg hover:bg-slate-200/70 active:bg-slate-300 transition-colors"
                    >
                      Bỏ chọn
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={handleToggleAddDebtor}
                    className="hidden sm:inline-flex text-amber-800 hover:text-amber-950 bg-amber-100/90 hover:bg-amber-200 px-2.5 py-1 rounded-lg border border-amber-300 font-bold text-xs items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 shadow-2xs"
                  >
                    <UserPlus className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    <span>{showAddDebtorForm ? 'Đóng' : 'Thêm người mới'}</span>
                  </button>
                </div>
              </div>

              {/* Unified Add Debtor Box */}
              {showAddDebtorForm && renderAddDebtorForm()}

              {/* Debtors List */}
              <div className="space-y-1.5 max-h-44 overflow-y-auto p-2 bg-slate-50 border border-slate-200 rounded-2xl">
                {debtors.length === 0 ? (
                  <div className="p-4 text-center text-xs text-slate-400">
                    Chưa có ai trong sổ. Hãy bấm "+ Thêm người mới" ở trên để thêm bạn bè!
                  </div>
                ) : (
                  debtors.map((d) => {
                    const isSelected = selectedDebtorIds.includes(d.id);
                    const isNewlyCreated = newlyCreatedDebtorIds.includes(d.id);
                    return (
                      <label
                        key={d.id}
                        className={`flex items-center justify-between p-2.5 rounded-xl transition-all cursor-pointer border ${
                          isNewlyCreated
                            ? 'bg-amber-100/80 border-amber-400 ring-1 ring-amber-300/80 shadow-2xs'
                            : isSelected
                            ? 'bg-amber-50/90 border-amber-300 shadow-2xs'
                            : 'hover:bg-white border-transparent'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => handleToggleDebtor(d.id)}
                            className="w-4 h-4 rounded text-amber-600 focus:ring-amber-500 accent-amber-600 shrink-0"
                          />
                          <div className="truncate">
                            <div className="flex items-center gap-1.5 truncate">
                              <span
                                className={`text-xs block truncate ${
                                  isNewlyCreated
                                    ? 'font-black text-amber-900'
                                    : isSelected
                                    ? 'font-bold text-amber-950'
                                    : 'font-semibold text-slate-800'
                                }`}
                              >
                                {d.name}
                              </span>
                              {isNewlyCreated && (
                                <span className="px-1.5 py-0.5 rounded-md bg-gradient-to-r from-amber-500 to-orange-500 text-white font-extrabold text-[10px] leading-none shrink-0 shadow-2xs whitespace-nowrap">
                                  Người mới
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                        <span className="text-xs font-bold text-amber-700 shrink-0 font-mono">
                          {numberOfPeople > 0 ? `+${formatVND(splitAmountPerPerson)}` : '—'}
                        </span>
                      </label>
                    );
                  })
                )}
              </div>

              {/* Auto-calculated participant breakdown + optional non-ledger guests stepper */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-3 bg-white border border-slate-200 rounded-2xl text-xs">
                <div className="min-w-0 space-y-0.5">
                  <div className="font-bold text-slate-800 flex items-center gap-1.5">
                    <Users className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    <span>
                      Tự động chia đều cho <strong className="font-mono text-amber-700">{numberOfPeople} người</strong>
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    {includeMe ? 'Tôi (1)' : 'Không tính Tôi'}
                    {selectedDebtorIds.length > 0 ? ` + ${selectedDebtorIds.length} người trong sổ` : ' · Chưa chọn bạn bè'}
                    {extraPeopleCount > 0 ? ` + ${extraPeopleCount} ngoài sổ` : ''}
                  </p>
                </div>

                <div className="flex items-center justify-between sm:justify-end gap-2 shrink-0 pt-1.5 sm:pt-0 border-t sm:border-t-0 border-slate-100">
                  <span className="text-[11px] font-medium text-slate-500 whitespace-nowrap">
                    Thêm người ngoài sổ:
                  </span>
                  <div className="inline-flex items-center gap-1 bg-slate-100 p-1 rounded-xl border border-slate-200/80">
                    <button
                      type="button"
                      onClick={() => setExtraPeopleCount((prev) => Math.max(0, prev - 1))}
                      disabled={extraPeopleCount <= 0}
                      className="w-6 h-6 rounded-lg bg-white hover:bg-slate-50 text-slate-700 disabled:opacity-40 flex items-center justify-center shadow-2xs cursor-pointer"
                      title="Giảm số người ngoài sổ"
                    >
                      <Minus className="w-3 h-3" />
                    </button>
                    <span className="w-6 text-center font-mono font-bold text-slate-900 text-xs">
                      {extraPeopleCount}
                    </span>
                    <button
                      type="button"
                      onClick={() => setExtraPeopleCount((prev) => Math.min(99, prev + 1))}
                      className="w-6 h-6 rounded-lg bg-white hover:bg-slate-50 text-slate-700 flex items-center justify-center shadow-2xs cursor-pointer"
                      title="Thêm người không ghi nợ (ví dụ trả tiền mặt tại chỗ)"
                    >
                      <Plus className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TRƯỜNG HỢP: BẠN BÈ ĐÃ THANH TOÁN (Tôi nợ họ, tích hợp tùy chọn Gán nợ trực tiếp - Không chia mục riêng) */}
          {payerType !== 'ME' && (
            <div className="space-y-3 p-3.5 sm:p-4 bg-rose-50/60 border border-rose-200 rounded-2xl">
              {/* 1. Chọn người đã đứng ra thanh toán */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="block font-bold text-xs text-rose-950 uppercase tracking-wider truncate">
                    1. Người thanh toán (*):
                  </label>
                  <button
                    type="button"
                    onClick={handleToggleAddDebtor}
                    className="text-amber-800 hover:text-amber-950 bg-amber-100/90 hover:bg-amber-200 px-2.5 py-1 rounded-lg border border-amber-300 font-bold text-xs inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 shadow-2xs"
                  >
                    <UserPlus className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    <span>{showAddDebtorForm ? 'Đóng' : 'Thêm mới'}</span>
                  </button>
                </div>

                {showAddDebtorForm && renderAddDebtorForm()}

                <select
                  value={payerDebtorId}
                  onChange={(e) => setPayerDebtorId(e.target.value)}
                  className="w-full px-3.5 py-2.5 bg-white border border-rose-300 rounded-xl text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-rose-500"
                >
                  {debtors.length === 0 ? (
                    <option value="">-- Sổ chưa có ai, bấm "+ Thêm người mới" --</option>
                  ) : (
                    debtors.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))
                  )}
                </select>
              </div>

              {/* Số người chia bill chỉ hiển thị ở chế độ Tôi nợ họ 1 phần (DEBTOR) */}
              {payerType === 'DEBTOR' && (
                <div className="p-3 bg-white rounded-xl border border-rose-200 text-xs text-rose-900 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <label
                      htmlFor="input-debtor-mode-people-count"
                      className="font-bold text-xs uppercase tracking-wider text-rose-950 flex items-center gap-1.5"
                    >
                      <Users className="w-3.5 h-3.5 text-rose-600" />
                      <span>Tổng số người chia bill (*):</span>
                    </label>
                    <div className="flex items-center gap-1">
                      {[2, 3, 4, 5].map((cnt) => (
                        <button
                          key={cnt}
                          type="button"
                          onClick={() => setDebtorModePeopleCount(String(cnt))}
                          className={`px-2 py-0.5 rounded-lg text-[11px] font-bold border transition-colors cursor-pointer ${
                            numberOfPeople === cnt
                              ? 'bg-rose-600 text-white border-rose-600'
                              : 'bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100'
                          }`}
                        >
                          {cnt}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    <div className="inline-flex items-center gap-1.5 bg-slate-50 p-1 rounded-xl border border-rose-200">
                      <button
                        type="button"
                        onClick={() =>
                          setDebtorModePeopleCount(String(Math.max(1, numberOfPeople - 1)))
                        }
                        disabled={numberOfPeople <= 1}
                        className="w-8 h-8 rounded-lg bg-white hover:bg-rose-50 text-rose-800 disabled:opacity-40 flex items-center justify-center border border-rose-100 cursor-pointer"
                      >
                        <Minus className="w-3.5 h-3.5" />
                      </button>
                      <input
                        id="input-debtor-mode-people-count"
                        type="number"
                        min="1"
                        max="999"
                        value={debtorModePeopleCount}
                        onChange={(e) => setDebtorModePeopleCount(e.target.value)}
                        onBlur={() => {
                          const parsed = parseInt(debtorModePeopleCount.replace(/\D/g, ''), 10);
                          const clamped = Number.isFinite(parsed) && parsed >= 1 ? Math.min(999, parsed) : 2;
                          setDebtorModePeopleCount(String(clamped));
                        }}
                        className="w-14 py-1 bg-white border border-rose-200 rounded-lg text-center text-base font-bold font-mono text-rose-950 focus:outline-none focus:ring-2 focus:ring-rose-500"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setDebtorModePeopleCount(String(Math.min(999, numberOfPeople + 1)))
                        }
                        className="w-8 h-8 rounded-lg bg-white hover:bg-rose-50 text-rose-800 flex items-center justify-center border border-rose-100 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <div className="text-right">
                      <span className="text-[11px] text-rose-700 font-medium block">
                        Phần Tôi nợ (chia {numberOfPeople}):
                      </span>
                      <p className="text-base font-bold font-mono text-rose-600">
                        -{formatVND(splitAmountPerPerson)}
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {/* Tùy chọn Gán nợ trực tiếp - TỐI ƯU KHÔNG CHIA LÀM MỤC RIÊNG */}
              <div className="pt-2 border-t border-rose-200/70 space-y-2.5">
                <label className="flex items-start gap-2.5 p-3 bg-white rounded-xl border border-rose-300/80 hover:border-purple-300 cursor-pointer select-none transition-all shadow-2xs">
                  <input
                    type="checkbox"
                    checked={payerType === 'DEBTOR_ASSIGNED'}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setPayerType('DEBTOR_ASSIGNED');
                        if (payerDebtorId) {
                          setSelectedDebtorIds((prev) => prev.filter((id) => id !== payerDebtorId));
                        }
                      } else {
                        setPayerType('DEBTOR');
                      }
                    }}
                    className="w-4 h-4 mt-0.5 rounded text-purple-600 focus:ring-purple-500 accent-purple-600 shrink-0"
                  />
                  <div className="text-xs">
                    <span className="font-bold text-slate-900 flex items-center gap-1.5">
                      <span className="text-purple-700">⚡ Họ nhờ tôi thu hộ từ các bạn khác (Gán nợ cho tôi)</span>
                    </span>
                    <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                      Tích vào đây nếu người thanh toán nhờ bạn đi thu tiền các bạn khác. Bạn nợ người trả tiền khoản ứng hộ, và các bạn được chọn sẽ nợ bạn.
                    </p>
                  </div>
                </label>

                {/* Khi bật Gán nợ: Mở rộng danh sách chọn các bạn cùng tham gia */}
                {payerType === 'DEBTOR_ASSIGNED' && (
                  <div className="space-y-3 pt-2 pl-2 border-l-2 border-purple-300">
                    {/* Tùy chọn người trả tiền có tham gia ăn chia không */}
                    <label className="flex items-center gap-2.5 p-2.5 bg-white rounded-xl border border-purple-200/80 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={payerIncluded}
                        onChange={(e) => setPayerIncluded(e.target.checked)}
                        className="w-4 h-4 rounded text-purple-600 focus:ring-purple-500 accent-purple-600 shrink-0"
                      />
                      <span className="text-xs text-slate-700 font-medium">
                        {payerDebtor?.name || 'Người thanh toán'} <strong>có tham gia</strong> ăn chia (tự chịu 1 phần của họ)
                      </span>
                    </label>

                    {/* Danh sách các bạn cùng tham gia nợ Tôi */}
                    <div className="space-y-2">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 sm:gap-2">
                        <label className="font-bold text-purple-950 text-xs uppercase tracking-wider truncate">
                          2. Chọn các bạn cùng tham gia nợ Tôi ({selectedDebtorIds.filter((id) => id !== payerDebtorId).length}):
                        </label>
                        <div className="flex items-center gap-1.5 text-xs whitespace-nowrap self-end sm:self-auto">
                          <button
                            type="button"
                            onClick={() => setSelectedDebtorIds(debtors.filter((d) => d.id !== payerDebtorId).map((d) => d.id))}
                            className="text-purple-700 hover:text-purple-900 font-semibold cursor-pointer px-1.5 py-0.5 rounded hover:bg-purple-100"
                          >
                            Chọn tất cả
                          </button>
                          <span className="text-purple-300">|</span>
                          <button
                            type="button"
                            onClick={() => setSelectedDebtorIds([])}
                            className="text-slate-500 hover:text-slate-700 font-medium cursor-pointer px-1.5 py-0.5 rounded hover:bg-slate-100"
                          >
                            Bỏ chọn
                          </button>
                        </div>
                      </div>

                      <div className="space-y-1.5 max-h-44 overflow-y-auto p-2 bg-white border border-purple-200 rounded-xl">
                        {debtors.filter((d) => d.id !== payerDebtorId).length === 0 ? (
                          <div className="p-3 text-center text-xs text-slate-400">
                            Chưa có bạn bè khác trong sổ. Hãy bấm "+ Thêm mới" ở trên để thêm người!
                          </div>
                        ) : (
                          debtors
                            .filter((d) => d.id !== payerDebtorId)
                            .map((d) => {
                              const isSelected = selectedDebtorIds.includes(d.id);
                              return (
                                <label
                                  key={d.id}
                                  className={`flex items-center justify-between p-2 rounded-lg transition-all cursor-pointer border ${
                                    isSelected
                                      ? 'bg-purple-50/90 border-purple-300 shadow-2xs'
                                      : 'hover:bg-slate-50 border-transparent'
                                  }`}
                                >
                                  <div className="flex items-center gap-2 min-w-0">
                                    <input
                                      type="checkbox"
                                      checked={isSelected}
                                      onChange={() => handleToggleDebtor(d.id)}
                                      className="w-4 h-4 rounded text-purple-600 focus:ring-purple-500 accent-purple-600 shrink-0"
                                    />
                                    <span className="text-xs font-semibold text-slate-800 truncate">
                                      {d.name}
                                    </span>
                                  </div>
                                  <span className="text-xs font-bold text-emerald-700 shrink-0 font-mono">
                                    +{formatVND(splitAmountPerPerson)}
                                  </span>
                                </label>
                              );
                            })
                        )}
                      </div>
                    </div>

                    {/* Auto breakdown + optional extra non-ledger people */}
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-2.5 bg-white rounded-xl border border-purple-200 text-xs">
                      <div className="text-[11px] text-slate-600">
                        Chia đều <strong className="text-purple-900 font-mono">{numberOfPeople} người</strong>{' '}
                        (Tôi{payerIncluded ? ` + ${payerDebtor?.name || 'Người trả'}` : ''} + {otherSelectedIdsForAssigned.length} bạn
                        {extraPeopleCount > 0 ? ` + ${extraPeopleCount} ngoài sổ` : ''})
                      </div>
                      <div className="flex items-center justify-between sm:justify-end gap-2 shrink-0">
                        <span className="text-[11px] text-slate-500">Ngoài sổ:</span>
                        <div className="inline-flex items-center gap-1 bg-slate-100 p-0.5 rounded-lg border border-slate-200">
                          <button
                            type="button"
                            onClick={() => setExtraPeopleCount((prev) => Math.max(0, prev - 1))}
                            disabled={extraPeopleCount <= 0}
                            className="w-6 h-6 rounded bg-white text-slate-700 disabled:opacity-40 flex items-center justify-center cursor-pointer"
                          >
                            <Minus className="w-3 h-3" />
                          </button>
                          <span className="w-5 text-center font-mono font-bold text-slate-900 text-xs">
                            {extraPeopleCount}
                          </span>
                          <button
                            type="button"
                            onClick={() => setExtraPeopleCount((prev) => Math.min(99, prev + 1))}
                            className="w-6 h-6 rounded bg-white text-slate-700 flex items-center justify-center cursor-pointer"
                          >
                            <Plus className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Tóm tắt dòng tiền gán nợ */}
                    {(() => {
                      const payerUpfront = payerIncluded
                        ? Math.max(0, totalAmount - splitAmountPerPerson)
                        : totalAmount;
                      const assignedCount = selectedDebtorIds.filter((id) => id !== payerDebtorId).length;
                      const totalCollectFromFriends = assignedCount * splitAmountPerPerson;
                      const ownerNetBurden = payerUpfront - totalCollectFromFriends;
                      return (
                        <div className="p-3 bg-white rounded-xl border border-purple-200 text-xs space-y-1.5">
                          <div className="font-bold text-purple-950 flex items-center gap-1.5">
                            <Sparkles className="w-3.5 h-3.5 text-purple-600" />
                            <span>Cơ chế gán nợ tự động:</span>
                          </div>
                          <div className="text-[11px] space-y-1 text-slate-700">
                            <p>
                              • Tôi nợ <strong>{payerDebtor?.name || 'Người thanh toán'}</strong>:{' '}
                              <strong className="text-rose-600 font-mono">-{formatVND(payerUpfront)}</strong>
                            </p>
                            <p>
                              • Các bạn nợ <strong>Tôi</strong>:{' '}
                              <strong className="text-emerald-700 font-mono">+{formatVND(totalCollectFromFriends)}</strong>{' '}
                              ({assignedCount} người x {formatVND(splitAmountPerPerson)})
                            </p>
                            <p>
                              • Bản thân Tôi tự chịu ròng:{' '}
                              <strong className="text-slate-900 font-mono">{formatVND(ownerNetBurden)}</strong>
                              {ownerNetBurden !== splitAmountPerPerson && (
                                <span className="text-slate-500 ml-1">
                                  (phần chia {formatVND(splitAmountPerPerson)}
                                  {extraPeopleCount > 0 ? ` + ${extraPeopleCount} ngoài sổ` : ''}
                                  {roundingDiff !== 0 ? ', đã gồm bù làm tròn' : ''})
                                </span>
                              )}
                            </p>
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Hộp tóm tắt tính toán */}
          <div className="p-4 bg-amber-50/80 text-amber-950 rounded-2xl space-y-2 text-xs border border-amber-200/80 shadow-2xs">
            <div className="flex items-center gap-1.5 font-bold text-amber-900 text-sm">
              <Sparkles className="w-4 h-4 text-amber-600" />
              <span>KẾT QUẢ PHÂN CHIA HÓA ĐƠN:</span>
            </div>
            <div className="grid grid-cols-2 gap-2 pt-1 border-t border-amber-200/60">
              <div>
                <span className="text-slate-500">• Số người chia:</span>{' '}
                <strong className="text-slate-900 text-sm font-mono">{numberOfPeople} người</strong>
              </div>
              <div>
                <span className="text-slate-500">• Tiền mỗi phần:</span>{' '}
                <strong className="text-amber-800 text-sm font-mono">
                  {formatVND(splitAmountPerPerson)}
                </strong>
              </div>
            </div>
            {roundingDiff !== 0 && (
              <div className="text-[11px] text-amber-800 bg-white/75 px-2.5 py-1.5 rounded-lg border border-amber-200/70">
                Làm tròn theo 1.000đ: Tổng chia ={' '}
                <strong className="font-mono">{formatVND(totalAfterSplit)}</strong> ({roundingDiff > 0 ? '+' : ''}
                {formatVND(roundingDiff)} so với bill gốc {formatVND(totalAmount)}).
              </div>
            )}

            <div className="pt-2 border-t border-amber-200/60 text-slate-700 text-[11px] leading-relaxed space-y-1">
              {payerType === 'ME' ? (
                <>
                  <div>
                    <span className="text-slate-600 font-semibold">• Phần của Tôi: </span>
                    {includeMe ? (
                      <strong className="font-mono text-slate-900">{formatVND(splitAmountPerPerson)}</strong>
                    ) : (
                      <strong className="font-mono text-emerald-700">0 đ (Tôi không tham gia — trả hộ nhóm)</strong>
                    )}
                  </div>
                  <div>
                    <span className="text-amber-700 font-bold">• Sẽ ghi nhận nợ (+): </span>
                    {selectedDebtorIds.length > 0 ? (
                      selectedDebtorIds
                        .map((id) => {
                          const deb = debtors.find((d) => d.id === id);
                          return `${deb?.name || id} (+${formatVND(splitAmountPerPerson)})`;
                        })
                        .join(', ')
                    ) : (
                      <span className="italic text-slate-400">Chưa chọn ai</span>
                    )}
                  </div>
                  {!includeMe && selectedDebtorIds.length > 0 && (
                    <div>
                      <span className="text-emerald-700 font-bold">• Tổng thu lại từ nhóm: </span>
                      <strong className="font-mono text-emerald-700">
                        +{formatVND(selectedDebtorIds.length * splitAmountPerPerson)}
                      </strong>
                    </div>
                  )}
                </>
              ) : payerType === 'DEBTOR' ? (
                <>
                  <span className="text-rose-700 font-bold">• Tôi nợ (-): </span>
                  <span>
                    Ghi nhận Tôi nợ <strong>{payerDebtor?.name || 'người này'}</strong>{' '}
                    <strong className="text-rose-600 font-mono">-{formatVND(splitAmountPerPerson)}</strong>.
                  </span>
                </>
              ) : (
                <>
                  <div className="space-y-1">
                    <div>
                      <span className="text-rose-700 font-bold">• Tôi nợ (-): </span>
                      <span>
                        Tôi nợ <strong>{payerDebtor?.name || 'Người thanh toán'}</strong>{' '}
                        <strong className="text-rose-600 font-mono">
                          -{formatVND(payerIncluded ? Math.max(0, totalAmount - splitAmountPerPerson) : totalAmount)}
                        </strong>
                      </span>
                    </div>
                    <div>
                      <span className="text-emerald-700 font-bold">• Các bạn nợ Tôi (+): </span>
                      {selectedDebtorIds.filter((id) => id !== payerDebtorId).length > 0 ? (
                        <span>
                          {selectedDebtorIds
                            .filter((id) => id !== payerDebtorId)
                            .map((id) => debtors.find((d) => d.id === id)?.name || id)
                            .join(', ')}{' '}
                          (<strong className="text-emerald-700 font-mono">+{formatVND(splitAmountPerPerson)}/người</strong>)
                        </span>
                      ) : (
                        <span className="italic text-slate-400">Chưa chọn bạn nào nợ tôi</span>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Ghi chú thêm (tùy chọn) */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Ghi chú thêm (không bắt buộc)
            </label>
            <input
              type="text"
              value={noteInput}
              onChange={(e) => setNoteInput(e.target.value)}
              placeholder="VD: Liên hoan cuối tuần, kèm tiền xe..."
              className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs focus:ring-2 focus:ring-amber-500 focus:border-amber-500 outline-hidden transition-all bg-white placeholder:text-slate-400"
            />
          </div>

          {/* Ảnh hóa đơn / Chứng từ (Tùy chọn) - Đồng nhất với form Ghi nợ */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1.5 uppercase tracking-wide">
              Ảnh hóa đơn / Chứng từ (Tùy chọn)
            </label>

            {/* Hidden file input: native picker handles both Camera and Photo Library */}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/*"
              onChange={handleImageUpload}
              onClick={(e) => {
                (e.target as HTMLInputElement).value = '';
              }}
              className="sr-only"
              tabIndex={-1}
            />

            {isUploadingImage ? (
              <div className="flex items-center justify-between gap-3 p-3.5 border border-amber-200 bg-amber-50/70 rounded-2xl text-amber-900 text-xs font-semibold shadow-2xs">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Loader2 className="w-4 h-4 text-amber-600 animate-spin shrink-0" />
                  <span className="truncate">Đang tối ưu & tải ảnh hóa đơn...</span>
                </div>
                <button
                  type="button"
                  onClick={handleCancelUpload}
                  className="px-2.5 py-1 text-[11px] font-bold text-rose-600 bg-white hover:bg-rose-50 border border-rose-200 rounded-lg shrink-0 cursor-pointer transition-colors"
                >
                  Hủy
                </button>
              </div>
            ) : billImage ? (
              <div className="flex items-center gap-3 p-3 bg-amber-50/50 border border-amber-200 rounded-2xl shadow-2xs">
                <img
                  src={billImage}
                  alt="Bill preview"
                  onError={(e) => {
                    const imgEl = e.currentTarget;
                    if (imgEl.dataset.retried) return;
                    const fallback = resolveBillImageFallback(imgEl.src);
                    if (fallback) {
                      imgEl.dataset.retried = '1';
                      imgEl.src = fallback;
                    }
                  }}
                  className="w-14 h-14 object-cover rounded-xl border border-amber-200 bg-white shrink-0 shadow-2xs"
                />
                <div className="flex-1 min-w-0 text-xs text-slate-600">
                  <div className="font-bold text-slate-900 truncate">Ảnh đính kèm cuộc vui</div>
                  <div className="text-[11px] text-amber-700 font-semibold mt-0.5">Đã lưu trữ chất lượng cao</div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="px-2.5 py-1.5 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-100 rounded-xl border border-slate-200 transition-colors cursor-pointer"
                  >
                    Đổi ảnh
                  </button>
                  <button
                    type="button"
                    onClick={() => setBillImage(undefined)}
                    className="p-1.5 text-rose-600 hover:bg-rose-50 rounded-xl text-xs font-semibold transition-colors cursor-pointer"
                    title="Xóa ảnh này"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ) : (
              <div
                onClick={() => fileInputRef.current?.click()}
                className="flex items-center gap-3 p-3.5 border-2 border-dashed border-slate-300 hover:border-amber-500 hover:bg-amber-50/40 rounded-2xl text-slate-700 hover:text-amber-800 transition-all cursor-pointer bg-white shadow-2xs active:scale-[0.99] group"
              >
                <div className="w-9 h-9 rounded-xl bg-slate-100 group-hover:bg-amber-100 flex items-center justify-center shrink-0 transition-colors">
                  <Upload className="w-4 h-4 text-slate-500 group-hover:text-amber-700" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-bold text-slate-800 group-hover:text-amber-900 truncate">
                    Tải ảnh hóa đơn / Chứng từ thanh toán
                  </div>
                  <div className="text-[11px] text-slate-400 group-hover:text-amber-700/80 truncate">
                    Chụp trực tiếp từ máy ảnh hoặc chọn từ thư viện ảnh
                  </div>
                </div>
              </div>
            )}
          </div>

            </div>

            {/* Sticky Action Footer */}
            <div
              className="p-4 sm:p-5 bg-white border-t border-slate-100 flex items-center gap-3 shrink-0 select-none"
              style={{
                paddingBottom: 'max(calc(env(safe-area-inset-bottom, 0px) + 12px), 16px)',
              }}
            >
              <button
                type="button"
                id="btn-cancel-split"
                onClick={onClose}
                disabled={isSubmitting}
                className="flex-1 py-3 px-4 bg-slate-100 hover:bg-slate-200 active:scale-95 text-slate-700 rounded-2xl text-sm font-bold transition-all cursor-pointer text-center disabled:opacity-50"
              >
                Hủy
              </button>
              <button
                type="submit"
                id="btn-confirm-split"
                disabled={isSubmitting}
                className="flex-[1.6] inline-flex items-center justify-center gap-2 py-3 px-5 bg-gradient-to-r from-amber-500 to-orange-600 hover:from-amber-600 hover:to-orange-700 text-white font-extrabold text-sm rounded-2xl shadow-md shadow-amber-500/25 active:scale-[0.98] transition-all cursor-pointer disabled:opacity-50"
              >
                <Rocket className={`w-4 h-4 ${isSubmitting ? 'animate-spin' : ''}`} />
                <span>
                  {isSubmitting
                    ? initialParty
                      ? 'Đang lưu...'
                      : 'Đang chia tiền...'
                    : initialParty
                    ? 'Lưu Thay Đổi'
                    : 'Xác Nhận Chia Tiền'}
                </span>
              </button>
            </div>
          </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    document.body
  )
: null;
};
