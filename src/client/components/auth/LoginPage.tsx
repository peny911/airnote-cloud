import {
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Download, Laptop, Lock, Monitor, Moon, ShieldCheck, Sparkles, Sun } from 'lucide-react';
import type { AuthUser, PortalInfoResponse } from '@shared/types';
import { ApiError, authApi, portalApi } from '@client/api/client';
import { BrandLogo } from '@client/components/BrandLogo';
import { burstSparkles } from '@client/utils/effects';
import type { ThemeMode } from '@client/utils/theme';

interface LoginPageProps {
  theme: ThemeMode;
  softGlow: boolean;
  initialPortalInfo?: PortalInfoResponse | null;
  onSetTheme: (next: ThemeMode, evt?: MouseEvent) => void;
  onInitialized?: () => void;
  onAuthenticated: (user: AuthUser) => void;
  onToast: (message: string) => void;
}

function formatFileSize(bytes: number | null): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function LoginPage({
  theme,
  softGlow,
  initialPortalInfo = null,
  onSetTheme,
  onInitialized,
  onAuthenticated,
  onToast,
}: LoginPageProps) {
  const [step, setStep] = useState<'password' | '2fa'>('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [setupUsername, setSetupUsername] = useState('');
  const [setupDisplayName, setSetupDisplayName] = useState('');
  const [setupPassword, setSetupPassword] = useState('');
  const [setupConfirmPassword, setSetupConfirmPassword] = useState('');
  const [challengeToken, setChallengeToken] = useState('');
  const [digits, setDigits] = useState<string[]>(['', '', '', '', '', '']);
  const [useRecovery, setUseRecovery] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [portalInfo, setPortalInfo] = useState<PortalInfoResponse | null>(initialPortalInfo);

  const digitRefs = useRef<Array<HTMLInputElement | null>>([]);
  const appVersion = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.2.0';

  useEffect(() => {
    if (initialPortalInfo) {
      setPortalInfo(initialPortalInfo);
      return;
    }
    let active = true;
    portalApi
      .info()
      .then((res) => {
        if (active) setPortalInfo(res);
      })
      .catch(() => {
        // Ignore portal info fetch failure so login stays uninterrupted
      });
    return () => {
      active = false;
    };
  }, [initialPortalInfo]);

  const isSetupMode = portalInfo?.initialized === false;

  const handleSetupSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedUsername = setupUsername.trim();
    const trimmedDisplayName = setupDisplayName.trim();
    if (!trimmedUsername) {
      setError('请输入管理员登录账号');
      return;
    }
    if (!trimmedDisplayName) {
      setError('请输入管理员显示姓名');
      return;
    }
    if (setupPassword.length < 8) {
      setError('管理员密码长度至少为 8 位');
      return;
    }
    if (setupPassword !== setupConfirmPassword) {
      setError('两次输入的密码不一致');
      return;
    }

    setLoading(true);
    try {
      const res = await authApi.setupAdmin({
        username: trimmedUsername,
        displayName: trimmedDisplayName,
        password: setupPassword,
      });
      setPortalInfo((prev) => (prev ? { ...prev, initialized: true } : prev));
      onInitialized?.();
      burstSparkles(null, softGlow);
      onToast('✦ 超级管理员已创建，欢迎使用 AirNote');
      onAuthenticated(res.user);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'ALREADY_INITIALIZED') {
        setPortalInfo((prev) => (prev ? { ...prev, initialized: true } : prev));
        onInitialized?.();
        setError('系统已完成初始化，请直接使用账号登录');
      } else {
        setError(err instanceof ApiError ? err.message : '初始化失败，请检查网络连接后重试');
      }
    } finally {
      setLoading(false);
    }
  };

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await authApi.login(username.trim(), password);
      if (res.status === 'requires_2fa') {
        setChallengeToken(res.challengeToken);
        setDigits(['', '', '', '', '', '']);
        setRecoveryCode('');
        setUseRecovery(false);
        setStep('2fa');
        window.setTimeout(() => digitRefs.current[0]?.focus(), 60);
      } else {
        burstSparkles(null, softGlow);
        onToast('✦ 欢迎回到 AirNote');
        onAuthenticated(res.user);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '登录请求失败，请检查网络连接');
    } finally {
      setLoading(false);
    }
  };

  const submit2fa = async (codeOverride?: string) => {
    setError(null);
    const code = useRecovery ? recoveryCode.trim() : (codeOverride ?? digits.join(''));
    if (!useRecovery && !/^\d{6}$/.test(code)) {
      setError('请输入完整的 6 位动态验证码');
      return;
    }
    if (useRecovery && code.replace(/[\s-]+/g, '').length < 8) {
      setError('请输入完整的 8 位备用恢复码');
      return;
    }

    setLoading(true);
    try {
      const res = await authApi.verify2fa(challengeToken, code, useRecovery);
      burstSparkles(null, softGlow);
      onToast(useRecovery ? '✦ 备用恢复码验证成功' : '✦ 2FA 验证通过，欢迎回到 AirNote');
      onAuthenticated(res.user);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CHALLENGE_EXPIRED') {
        setStep('password');
      }
      setError(err instanceof ApiError ? err.message : '验证失败，请重试');
    } finally {
      setLoading(false);
    }
  };

  const handleDigitChange = (idx: number, raw: string) => {
    const cleaned = raw.replace(/\D/g, '');
    if (!cleaned) {
      const next = [...digits];
      next[idx] = '';
      setDigits(next);
      return;
    }

    if (cleaned.length > 1) {
      const chars = cleaned.slice(0, 6).split('');
      const next = ['', '', '', '', '', ''];
      chars.forEach((ch, i) => {
        next[i] = ch;
      });
      setDigits(next);
      const focusIdx = Math.min(chars.length, 5);
      digitRefs.current[focusIdx]?.focus();
      if (chars.length === 6) {
        void submit2fa(next.join(''));
      }
      return;
    }

    const next = [...digits];
    next[idx] = cleaned;
    setDigits(next);
    if (idx < 5) {
      digitRefs.current[idx + 1]?.focus();
    } else if (next.every((d) => d.length === 1)) {
      void submit2fa(next.join(''));
    }
  };

  const handleDigitKeyDown = (idx: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace' && !digits[idx] && idx > 0) {
      digitRefs.current[idx - 1]?.focus();
    }
  };

  const handleDigitPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
    if (pasted.length > 0) {
      e.preventDefault();
      const next = ['', '', '', '', '', ''];
      pasted.split('').forEach((ch, i) => {
        next[i] = ch;
      });
      setDigits(next);
      digitRefs.current[Math.min(pasted.length, 5)]?.focus();
      if (pasted.length === 6) {
        void submit2fa(next.join(''));
      }
    }
  };

  const desktopClient = portalInfo?.desktopClient;
  const desktopSizeLabel = formatFileSize(desktopClient?.sizeBytes ?? null);

  const clientDownloadCard = (
    <div
      className="crystal-card rounded-3xl p-4 sm:p-5 flex items-center justify-between gap-4"
      style={{
        background: 'var(--glass-panel)',
        border: '1px solid var(--border-soft)',
      }}
    >
      <div className="flex items-center gap-3.5 min-w-0">
        <div
          className="w-10 h-10 rounded-2xl flex items-center justify-center shrink-0"
          style={{
            background: 'var(--brand-soft)',
            border: '1px solid var(--border-strong)',
            color: 'var(--brand)',
          }}
        >
          <Laptop className="w-5 h-5" />
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold truncate">macOS 桌面客户端</span>
            <span
              className="font-mono-num text-[11px] px-1.5 py-0.5 rounded-md"
              style={{
                background: 'var(--glass-subtle)',
                color: 'var(--text-muted)',
              }}
            >
              v{appVersion}
            </span>
          </div>
          <p className="text-xs mt-0.5 truncate" style={{ color: 'var(--text-muted)' }}>
            {desktopClient?.available
              ? `轻量原生窗口直连本私有实例${desktopSizeLabel ? ` · ${desktopSizeLabel}` : ''}`
              : '暂未放置安装包，如需桌面端请联系管理员'}
          </p>
        </div>
      </div>

      {desktopClient?.available && desktopClient.downloadUrl ? (
        <a
          href={desktopClient.downloadUrl}
          download={desktopClient.fileName}
          className="shrink-0 inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[36px] rounded-xl text-xs font-semibold transition-all hover:opacity-90"
          style={{
            background: 'var(--glass-elevated)',
            border: '1px solid var(--border-strong)',
            color: 'var(--text-primary)',
            boxShadow: 'var(--shadow-pill)',
          }}
        >
          <Download className="w-3.5 h-3.5" style={{ color: 'var(--brand)' }} />
          <span>下载</span>
        </a>
      ) : (
        <span
          className="shrink-0 px-2.5 py-1.5 rounded-xl text-[11px] font-medium"
          style={{
            background: 'var(--glass-subtle)',
            color: 'var(--text-muted)',
            border: '1px solid var(--border-soft)',
          }}
        >
          仅内部提供
        </span>
      )}
    </div>
  );

  return (
    <main className="relative z-10 flex-1 flex flex-col min-h-[100dvh] overflow-y-auto">
      {/* 顶部极简状态栏 */}
      <header className="w-full max-w-[960px] mx-auto px-5 sm:px-8 pt-5 sm:pt-7 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <BrandLogo size="sm" />
          <span className="text-sm font-bold tracking-tight">AirNote</span>
          <span
            className="font-mono-num text-[11px] px-2 py-0.5 rounded-full"
            style={{
              background: 'var(--glass-subtle)',
              border: '1px solid var(--border-soft)',
              color: 'var(--text-muted)',
            }}
          >
            v{appVersion}
          </span>
        </div>

        <button
          type="button"
          onClick={(e) => {
            const nextTheme: ThemeMode =
              theme === 'light' ? 'dark' : theme === 'dark' ? 'auto' : 'light';
            onSetTheme(nextTheme, e);
          }}
          aria-label={
            theme === 'light'
              ? '切换为星钻夜幕主题'
              : theme === 'dark'
                ? '切换为自动跟随系统外观'
                : '切换为冰晶晨露主题'
          }
          title={
            theme === 'light'
              ? '当前：冰晶晨露（浅色），点击切换为深色'
              : theme === 'dark'
                ? '当前：星钻夜幕（深色），点击切换为自动'
                : '当前：跟随系统（自动），点击切换为浅色'
          }
          className="w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer transition-colors"
          style={{
            background: 'var(--glass-panel)',
            border: '1px solid var(--border-soft)',
            color: 'var(--text-secondary)',
          }}
        >
          {theme === 'light' ? (
            <Sun className="w-4 h-4" />
          ) : theme === 'dark' ? (
            <Moon className="w-4 h-4" />
          ) : (
            <Monitor className="w-4 h-4" />
          )}
        </button>
      </header>

      {/* 主体居中私有门户 */}
      <div className="flex-1 flex items-center justify-center px-4 sm:px-8 py-8 sm:py-10">
        <div className="w-full max-w-[920px] grid grid-cols-1 lg:grid-cols-[1.08fr_420px] gap-8 lg:gap-12 items-center">
          {/* 左侧：桌面端极简私有空间欢迎区 + 内部客户端下载 */}
          <section className="hidden lg:flex flex-col gap-6 pr-2">
            <div className="inline-flex items-center gap-2 self-start px-3 py-1.5 rounded-full text-xs font-medium"
              style={{
                background: 'var(--brand-soft)',
                border: '1px solid var(--border-strong)',
                color: 'var(--brand)',
              }}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{isSetupMode ? '首次部署初始化' : '私有云端笔记空间'}</span>
            </div>

            <div>
              <h1 className="text-4xl font-extrabold tracking-tight leading-[1.18]">
                {isSetupMode ? '欢迎来到 AirNote' : '轻盈如风，私密如初'}
              </h1>
              <p
                className="text-[15px] mt-4 leading-relaxed max-w-[400px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {isSetupMode
                  ? '系统尚未初始化。创建首位超级管理员账号后，即可立即开启私有云端笔记空间，并随时在设置中邀请其他成员或开启 2FA 保护。'
                  : '受邀成员专属的多端云端记事本。笔记本、彩晶分区与页面层级清晰有序，数据严格隔离存储于本私有实例。'}
              </p>
            </div>

            <div className="flex flex-wrap gap-2.5">
              {(isSetupMode
                ? [
                    { icon: ShieldCheck, label: '初始化后自动登录' },
                    { icon: Lock, label: '完成后自动关闭此入口' },
                  ]
                : [
                    { icon: Lock, label: '封闭邀请制' },
                    { icon: ShieldCheck, label: '自选 2FA 保护' },
                  ]
              ).map(({ icon: Icon, label }) => (
                <span
                  key={label}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium"
                  style={{
                    background: 'var(--glass-panel)',
                    border: '1px solid var(--border-soft)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Icon className="w-3.5 h-3.5" style={{ color: 'var(--brand)' }} />
                  {label}
                </span>
              ))}
            </div>

            <div className="pt-2">{clientDownloadCard}</div>
          </section>

          {/* 右侧（移动端主视图）：琉璃登录卡片 */}
          <div className="w-full max-w-[420px] mx-auto lg:mx-0 flex flex-col gap-4">
            <div className="crystal-card specular-track w-full rounded-[32px] p-7 sm:p-8 animate-crystal">
              <div className="flex flex-col items-center text-center mb-7">
                <div className="mb-4">
                  <BrandLogo size="lg" />
                </div>
                <h2 className="text-2xl font-extrabold tracking-tight">
                  {isSetupMode
                    ? '初始化超级管理员'
                    : step === 'password'
                      ? '登录 AirNote'
                      : '两步安全验证'}
                </h2>
                <p className="text-xs mt-1.5" style={{ color: 'var(--text-muted)' }}>
                  {isSetupMode
                    ? '设置首位管理员账号，完成后将自动切换为封闭邀请制'
                    : step === 'password'
                      ? '请使用受邀成员账号进入你的私密工作台'
                      : '验证通过后将建立加密会话'}
                </p>
              </div>

              {error && (
                <div
                  className="mb-4 px-3.5 py-2.5 rounded-2xl text-xs font-medium leading-relaxed animate-crystal"
                  style={{
                    background: 'rgba(244, 63, 94, 0.12)',
                    border: '1px solid rgba(244, 63, 94, 0.30)',
                    color: '#f43f5e',
                  }}
                >
                  {error}
                </div>
              )}

              {isSetupMode ? (
                <form onSubmit={handleSetupSubmit} className="space-y-3.5">
                  <div>
                    <label
                      htmlFor="setup-username"
                      className="block text-xs font-semibold mb-1.5"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      管理员登录账号 / 邮箱
                    </label>
                    <input
                      id="setup-username"
                      type="text"
                      autoComplete="username"
                      autoFocus
                      required
                      maxLength={100}
                      value={setupUsername}
                      onChange={(e) => setSetupUsername(e.target.value)}
                      placeholder="例如：admin@airnote.local"
                      className="w-full px-4 py-2.5 rounded-2xl text-[16px] sm:text-sm outline-none transition-colors"
                      style={{
                        background: 'var(--glass-input)',
                        border: '1px solid var(--border-strong)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="setup-display-name"
                      className="block text-xs font-semibold mb-1.5"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      显示姓名
                    </label>
                    <input
                      id="setup-display-name"
                      type="text"
                      autoComplete="name"
                      required
                      maxLength={60}
                      value={setupDisplayName}
                      onChange={(e) => setSetupDisplayName(e.target.value)}
                      placeholder="例如：管理员"
                      className="w-full px-4 py-2.5 rounded-2xl text-[16px] sm:text-sm outline-none transition-colors"
                      style={{
                        background: 'var(--glass-input)',
                        border: '1px solid var(--border-strong)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="setup-password"
                      className="block text-xs font-semibold mb-1.5"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      管理员密码（至少 8 位）
                    </label>
                    <input
                      id="setup-password"
                      type="password"
                      autoComplete="new-password"
                      required
                      minLength={8}
                      maxLength={128}
                      value={setupPassword}
                      onChange={(e) => setSetupPassword(e.target.value)}
                      placeholder="请输入安全密码"
                      className="w-full px-4 py-2.5 rounded-2xl text-[16px] sm:text-sm outline-none transition-colors"
                      style={{
                        background: 'var(--glass-input)',
                        border: '1px solid var(--border-strong)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="setup-confirm-password"
                      className="block text-xs font-semibold mb-1.5"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      确认密码
                    </label>
                    <input
                      id="setup-confirm-password"
                      type="password"
                      autoComplete="new-password"
                      required
                      minLength={8}
                      maxLength={128}
                      value={setupConfirmPassword}
                      onChange={(e) => setSetupConfirmPassword(e.target.value)}
                      placeholder="请再次输入密码"
                      className="w-full px-4 py-2.5 rounded-2xl text-[16px] sm:text-sm outline-none transition-colors"
                      style={{
                        background: 'var(--glass-input)',
                        border: '1px solid var(--border-strong)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={loading}
                    className="btn-crystal w-full py-3 rounded-2xl text-sm font-semibold cursor-pointer mt-1"
                  >
                    {loading ? '正在初始化...' : '创建管理员并进入工作台'}
                  </button>

                  <div className="text-center pt-1.5">
                    <span
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px]"
                      style={{
                        background: 'var(--glass-subtle)',
                        border: '1px solid var(--border-soft)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      <Lock className="w-3 h-3" />
                      初始化完成后此入口永久关闭，后续成员由管理员创建
                    </span>
                  </div>
                </form>
              ) : step === 'password' ? (
                <form onSubmit={handlePasswordSubmit} className="space-y-4">
                  <div>
                    <label
                      htmlFor="login-username"
                      className="block text-xs font-semibold mb-1.5"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      账号 / 邮箱
                    </label>
                    <input
                      id="login-username"
                      type="text"
                      autoComplete="username"
                      required
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="请输入受邀登录账号"
                      className="w-full px-4 py-2.5 rounded-2xl text-[16px] sm:text-sm outline-none transition-colors"
                      style={{
                        background: 'var(--glass-input)',
                        border: '1px solid var(--border-strong)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="login-password"
                      className="block text-xs font-semibold mb-1.5"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      密码
                    </label>
                    <input
                      id="login-password"
                      type="password"
                      autoComplete="current-password"
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="请输入登录密码"
                      className="w-full px-4 py-2.5 rounded-2xl text-[16px] sm:text-sm outline-none transition-colors"
                      style={{
                        background: 'var(--glass-input)',
                        border: '1px solid var(--border-strong)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={loading}
                    className="btn-crystal w-full py-3 rounded-2xl text-sm font-semibold cursor-pointer"
                  >
                    {loading ? '正在验证...' : '登录'}
                  </button>

                  <div className="text-center pt-2">
                    <span
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px]"
                      style={{
                        background: 'var(--glass-subtle)',
                        border: '1px solid var(--border-soft)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      <Lock className="w-3 h-3" />
                      仅限受邀成员使用，如需账号请联系管理员
                    </span>
                  </div>
                </form>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submit2fa();
                  }}
                  className="space-y-5 animate-crystal"
                >
                  <div
                    className="p-3.5 rounded-2xl text-xs leading-relaxed"
                    style={{
                      background: 'var(--callout-bg)',
                      border: '1px solid var(--callout-border)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {useRecovery ? (
                      <>
                        请输入开启 2FA 时保存的{' '}
                        <strong style={{ color: 'var(--text-primary)' }}>8 位一次性备用恢复码</strong>
                        （使用后立即作废）。
                      </>
                    ) : (
                      <>
                        该账号已开启 2FA，请输入{' '}
                        <strong style={{ color: 'var(--text-primary)' }}>
                          Google / Microsoft Authenticator
                        </strong>{' '}
                        中的 6 位动态验证码。
                      </>
                    )}
                  </div>

                  {useRecovery ? (
                    <input
                      type="text"
                      autoFocus
                      value={recoveryCode}
                      onChange={(e) => setRecoveryCode(e.target.value)}
                      placeholder="例如：ABCD-EFGH"
                      className="font-mono-num w-full px-4 py-3 rounded-2xl text-center text-[16px] sm:text-lg font-bold tracking-[0.2em] uppercase outline-none"
                      style={{
                        background: 'var(--glass-input)',
                        border: '1.5px solid var(--brand)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  ) : (
                    <div className="grid grid-cols-6 gap-2">
                      {digits.map((digit, idx) => (
                        <input
                          key={idx}
                          ref={(el) => {
                            digitRefs.current[idx] = el;
                          }}
                          type="text"
                          inputMode="numeric"
                          autoComplete={idx === 0 ? 'one-time-code' : 'off'}
                          maxLength={6}
                          value={digit}
                          onChange={(e) => handleDigitChange(idx, e.target.value)}
                          onKeyDown={(e) => handleDigitKeyDown(idx, e)}
                          onPaste={handleDigitPaste}
                          aria-label={`验证码第 ${idx + 1} 位`}
                          className="font-mono-num h-12 rounded-2xl text-center text-[18px] font-bold outline-none transition-all"
                          style={{
                            background: 'var(--glass-input)',
                            border: digit ? '1.5px solid var(--brand)' : '1px solid var(--border-strong)',
                            color: 'var(--text-primary)',
                          }}
                        />
                      ))}
                    </div>
                  )}

                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setStep('password');
                        setError(null);
                      }}
                      className="px-4 py-2.5 rounded-2xl text-xs font-semibold cursor-pointer"
                      style={{ background: 'var(--glass-subtle)', color: 'var(--text-secondary)' }}
                    >
                      返回
                    </button>
                    <button
                      type="submit"
                      disabled={loading}
                      className="btn-crystal flex-1 py-2.5 rounded-2xl text-sm font-semibold cursor-pointer"
                    >
                      {loading ? '正在校验...' : '验证并进入'}
                    </button>
                  </div>

                  <div className="text-center">
                    <button
                      type="button"
                      onClick={() => {
                        setUseRecovery((prev) => !prev);
                        setError(null);
                      }}
                      className="text-xs font-semibold cursor-pointer hover:underline"
                      style={{ color: 'var(--brand)' }}
                    >
                      {useRecovery ? '改用 6 位动态验证码' : '无法访问密码器？使用 8 位备用恢复码'}
                    </button>
                  </div>
                </form>
              )}
            </div>

            {/* 移动端 / 窄屏：登录卡片下方轻巧呈现客户端下载条 */}
            <div className="lg:hidden">{clientDownloadCard}</div>
          </div>
        </div>
      </div>
    </main>
  );
}
