/**
 * WebAuthn Biometrics Service (FaceID / Touch ID / Windows Hello / Android Biometrics)
 * Cung cấp đăng nhập và xác thực sinh trắc học 1-chạm bảo mật chuẩn W3C WebAuthn
 */

const STORAGE_KEY_CREDENTIAL_ID = 'so_ghi_no_biometric_cred_id';
const STORAGE_KEY_ENABLED = 'so_ghi_no_biometric_enabled';
const STORAGE_KEY_AUTH_TOKEN = 'so_ghi_no_biometric_auth_payload';

const IDB_NAME = 'so_ghi_no_biometrics_db';
const IDB_STORE = 'keys';
const IDB_KEY_NAME = 'owner_biometric_aes_key';

function openBiometricKeyDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB không khả dụng'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Lỗi mở kho khóa sinh trắc học'));
  });
}

async function getStoredAesKey(): Promise<CryptoKey | null> {
  const db = await openBiometricKeyDb();
  try {
    return await new Promise<CryptoKey | null>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY_NAME);
      req.onsuccess = () => resolve((req.result as CryptoKey) || null);
      req.onerror = () => reject(req.error || new Error('Lỗi đọc khóa sinh trắc học'));
    });
  } finally {
    db.close();
  }
}

async function getOrCreateAesKey(): Promise<CryptoKey> {
  const existing = await getStoredAesKey();
  if (existing) return existing;

  if (!crypto?.subtle) {
    throw new Error('Trình duyệt không hỗ trợ mã hóa Web Crypto');
  }
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  const db = await openBiometricKeyDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const req = tx.objectStore(IDB_STORE).put(key, IDB_KEY_NAME);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('Lỗi lưu khóa sinh trắc học'));
    });
  } finally {
    db.close();
  }
  return key;
}

async function clearStoredAesKey(): Promise<void> {
  try {
    const db = await openBiometricKeyDb();
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const req = tx.objectStore(IDB_STORE).delete(IDB_KEY_NAME);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
      });
    } finally {
      db.close();
    }
  } catch {
    // ignore cleanup error
  }
}

async function encryptPasscodeForStorage(passcode: string): Promise<string> {
  if (!crypto?.subtle) {
    throw new Error('Thiết bị không hỗ trợ mã hóa an toàn Web Crypto');
  }
  const key = await getOrCreateAesKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(passcode);
  const cipherBuffer = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  return JSON.stringify({
    v: 2,
    iv: bufferToBase64Url(iv.buffer),
    ct: bufferToBase64Url(cipherBuffer),
  });
}

async function decryptPasscodeFromStorage(rawPayload: string): Promise<string> {
  if (!rawPayload || !crypto?.subtle) return '';
  let parsed: { v?: number; iv?: string; ct?: string } | null = null;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    return '';
  }
  if (!parsed || parsed.v !== 2 || !parsed.iv || !parsed.ct) {
    return '';
  }
  const key = await getStoredAesKey();
  if (!key) return '';
  const iv = new Uint8Array(base64UrlToBuffer(parsed.iv));
  const cipherBuffer = base64UrlToBuffer(parsed.ct);
  const plainBuffer = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipherBuffer);
  return new TextDecoder().decode(plainBuffer);
}

// Chuyển đổi ArrayBuffer sang Base64Url và ngược lại
function bufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64UrlToBuffer(base64Url: string): ArrayBuffer {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding)
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const rawData = atob(base64);
  const buffer = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) {
    buffer[i] = rawData.charCodeAt(i);
  }
  return buffer.buffer;
}

/**
 * Kiểm tra xem thiết bị và trình duyệt hiện tại có hỗ trợ FaceID / Vân tay (Platform Authenticator) hay không
 */
export async function isBiometricsAvailable(): Promise<boolean> {
  if (typeof window === 'undefined' || !window.PublicKeyCredential) {
    return false;
  }
  try {
    if (typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== 'function') {
      return false;
    }
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch (err) {
    console.warn('Lỗi kiểm tra sinh trắc học:', err);
    return false;
  }
}

/**
 * Kiểm tra xem người dùng đã từng đăng ký FaceID / Vân tay trên thiết bị này chưa
 */
export function isBiometricsEnrolled(): boolean {
  if (typeof window === 'undefined') return false;
  const isEnabled = localStorage.getItem(STORAGE_KEY_ENABLED) === 'true';
  const credId = localStorage.getItem(STORAGE_KEY_CREDENTIAL_ID);
  const payload = localStorage.getItem(STORAGE_KEY_AUTH_TOKEN);
  return Boolean(isEnabled && credId && payload);
}

/**
 * Đăng ký FaceID / Touch ID mới cho Chủ Sổ Nợ
 * @param ownerPasscode Mật khẩu của chủ sổ để mã hóa an toàn cho việc mở khóa phiên
 */
export async function registerBiometrics(
  ownerPasscode: string
): Promise<{ success: boolean; message?: string }> {
  try {
    const cleanPasscode = (ownerPasscode || '').trim();
    if (!cleanPasscode) {
      return {
        success: false,
        message: 'Vui lòng nhập mật khẩu quản trị trước khi kích hoạt FaceID.',
      };
    }

    const available = await isBiometricsAvailable();
    if (!available) {
      return {
        success: false,
        message: 'Thiết bị hoặc trình duyệt của bạn không hỗ trợ FaceID / Vân tay.',
      };
    }

    const challenge = new Uint8Array(32);
    crypto.getRandomValues(challenge);

    const userId = new Uint8Array(16);
    crypto.getRandomValues(userId);

    const rpId = window.location.hostname === 'localhost' ? 'localhost' : window.location.hostname;

    const publicKeyCredentialCreationOptions = {
      challenge,
      rp: {
        name: 'Sổ Ghi Nợ',
        id: rpId,
      },
      user: {
        id: userId,
        name: 'owner@soghino.local',
        displayName: 'Chủ Sổ Ghi Nợ',
      },
      pubKeyCredParams: [
        { alg: -7, type: 'public-key' as const }, // ES256
        { alg: -257, type: 'public-key' as const }, // RS256
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform' as const, // Bắt buộc dùng FaceID / Touch ID / Vân tay của chính thiết bị
        userVerification: 'required' as const,
        residentKey: 'preferred' as const,
      },
      hints: ['client-device'],
      timeout: 60000,
      attestation: 'none' as const,
    } as PublicKeyCredentialCreationOptions;

    const credential = (await navigator.credentials.create({
      publicKey: publicKeyCredentialCreationOptions,
    })) as PublicKeyCredential | null;

    if (!credential) {
      return {
        success: false,
        message: 'Không nhận được xác thực FaceID từ thiết bị.',
      };
    }

    const encryptedPayload = await encryptPasscodeForStorage(cleanPasscode);
    const credIdBase64 = bufferToBase64Url(credential.rawId);
    localStorage.setItem(STORAGE_KEY_CREDENTIAL_ID, credIdBase64);
    localStorage.setItem(STORAGE_KEY_ENABLED, 'true');
    localStorage.setItem(STORAGE_KEY_AUTH_TOKEN, encryptedPayload);

    return {
      success: true,
      message: 'Kích hoạt FaceID / Vân tay thành công!',
    };
  } catch (err: any) {
    console.warn('Lỗi đăng ký FaceID:', err);
    if (err?.name === 'NotAllowedError') {
      return {
        success: false,
        message: 'Bạn đã hủy quét FaceID / Vân tay hoặc thiết bị từ chối quyền truy cập.',
      };
    }
    return {
      success: false,
      message: err?.message || 'Không thể thiết lập FaceID trên thiết bị này.',
    };
  }
}

/**
 * Đăng nhập bằng FaceID / Touch ID
 * Yêu cầu người dùng quét mặt / vân tay trên thiết bị và giải mã thông tin xác thực
 */
export async function authenticateWithBiometrics(): Promise<{
  success: boolean;
  passcode?: string;
  message?: string;
}> {
  try {
    const credIdBase64 = localStorage.getItem(STORAGE_KEY_CREDENTIAL_ID);
    if (!credIdBase64) {
      return {
        success: false,
        message: 'Chưa có FaceID nào được liên kết với ứng dụng trên thiết bị này.',
      };
    }

    const challenge = new Uint8Array(32);
    crypto.getRandomValues(challenge);

    const rpId = window.location.hostname === 'localhost' ? 'localhost' : window.location.hostname;

    const publicKeyCredentialRequestOptions = {
      challenge,
      rpId,
      allowCredentials: [
        {
          id: base64UrlToBuffer(credIdBase64),
          type: 'public-key' as const,
          transports: ['internal' as const],
        },
      ],
      userVerification: 'required' as const, // Bắt buộc FaceID/TouchID thật
      hints: ['client-device'],
      timeout: 60000,
    } as PublicKeyCredentialRequestOptions;

    const assertion = (await navigator.credentials.get({
      publicKey: publicKeyCredentialRequestOptions,
    })) as PublicKeyCredential | null;

    if (!assertion) {
      return {
        success: false,
        message: 'Xác thực sinh trắc học không thành công.',
      };
    }

    // Giải mã passcode đã lưu trữ bằng AES-GCM để hoàn tất đăng nhập phiên Chủ Nợ
    const payload = localStorage.getItem(STORAGE_KEY_AUTH_TOKEN);
    let recoveredPasscode = '';
    if (payload) {
      try {
        recoveredPasscode = (await decryptPasscodeFromStorage(payload)).trim();
      } catch {
        recoveredPasscode = '';
      }
    }

    if (!recoveredPasscode) {
      disableBiometrics();
      return {
        success: false,
        message: 'Thông tin sinh trắc học đã hết hạn hoặc mật khẩu đã thay đổi. Vui lòng đăng nhập bằng mật khẩu và bật lại FaceID.',
      };
    }

    return {
      success: true,
      passcode: recoveredPasscode,
      message: 'Xác thực FaceID thành công!',
    };
  } catch (err: any) {
    console.warn('Lỗi xác thực FaceID:', err);
    if (err?.name === 'NotAllowedError') {
      return {
        success: false,
        message: 'Quét FaceID bị hủy hoặc không khớp khuôn mặt/vân tay.',
      };
    }
    return {
      success: false,
      message: err?.message || 'Lỗi quét FaceID / Vân tay.',
    };
  }
}

/**
 * Hủy liên kết FaceID / Vân tay
 */
export function disableBiometrics(): void {
  if (typeof window === 'undefined') return;
  localStorage.removeItem(STORAGE_KEY_CREDENTIAL_ID);
  localStorage.removeItem(STORAGE_KEY_ENABLED);
  localStorage.removeItem(STORAGE_KEY_AUTH_TOKEN);
  void clearStoredAesKey();
}
