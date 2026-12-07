import { type MouseEvent, useCallback, useEffect, useState } from 'react';
import type { AuthUser, PortalInfoResponse, SearchResultItem } from '@shared/types';
import { authApi, portalApi } from '@client/api/client';
import { BrandLogo } from '@client/components/BrandLogo';
import { LoginPage } from '@client/components/auth/LoginPage';
import { DesktopWorkspace } from '@client/components/desktop/DesktopWorkspace';
import { RemoteConflictModal } from '@client/components/modals/RemoteConflictModal';
import { type MobileScreen, MobileWorkspace } from '@client/components/mobile/MobileWorkspace';
import { QuickSearchModal } from '@client/components/search/QuickSearchModal';
import { ForceChangePasswordModal } from '@client/components/security/ForceChangePasswordModal';
import { SecurityModal } from '@client/components/security/SecurityModal';
import { SettingsModal } from '@client/components/settings/SettingsModal';
import { useWorkspace } from '@client/stores/useWorkspace';
import {
  burstSparkles,
  triggerEntranceSheen,
  useSpecularTracking,
} from '@client/utils/effects';
import {
  type ResolvedTheme,
  type ThemeMode,
  getSystemTheme,
  readStoredTheme,
  resolveTheme,
  saveStoredTheme,
  subscribeSystemTheme,
} from '@client/utils/theme';

export function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [portalInfo, setPortalInfo] = useState<PortalInfoResponse | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [theme, setTheme] = useState<ThemeMode>(readStoredTheme);
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(getSystemTheme);
  const [softGlow, setSoftGlow] = useState<boolean>(
    () => localStorage.getItem('airnote-glow') === 'soft',
  );

  const [mobileScreen, setMobileScreen] = useState<MobileScreen>('notebooks');
  const [searchOpen, setSearchOpen] = useState(false);
  const [securityOpen, setSecurityOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  useSpecularTracking();

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  const workspace = useWorkspace(Boolean(user), showToast, portalInfo?.realtimeTransport ?? 'sse');

  useEffect(() => {
    return subscribeSystemTheme(setSystemTheme);
  }, []);

  const resolvedTheme = resolveTheme(theme, systemTheme);

  useEffect(() => {
    document.documentElement.style.colorScheme = resolvedTheme;
  }, [resolvedTheme]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    let active = true;
    Promise.allSettled([authApi.me(), portalApi.info()])
      .then(([meRes, portalRes]) => {
        if (!active) return;
        if (meRes.status === 'fulfilled') {
          setUser(meRes.value.user);
        } else {
          setUser(null);
        }
        if (portalRes.status === 'fulfilled') {
          setPortalInfo(portalRes.value);
        }
      })
      .finally(() => {
        if (active) setCheckingAuth(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!checkingAuth) {
      triggerEntranceSheen(softGlow);
    }
  }, [checkingAuth, user?.id, softGlow]);

  // Global keyboard shortcuts: ⌘K / Ctrl+K for search, Escape to close modals
  useEffect(() => {
    if (!user) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      } else if (e.key === 'Escape') {
        setSearchOpen(false);
        setSecurityOpen(false);
        setSettingsOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [user]);

  const handleSetTheme = (next: ThemeMode, evt?: MouseEvent) => {
    if (next === theme) return;
    setTheme(next);
    saveStoredTheme(next);
    burstSparkles(evt, softGlow);
    if (next === 'auto') {
      showToast(
        `✦ 已切换为自动外观（当前跟随系统：${systemTheme === 'dark' ? '星钻夜幕' : '冰晶晨露'}）`,
      );
    } else {
      showToast(next === 'dark' ? '✦ 已切换为星钻夜幕主题' : '✦ 已切换为冰晶晨露主题');
    }
  };

  const handleSetSoftGlow = (next: boolean, evt?: MouseEvent) => {
    if (next === softGlow) return;
    setSoftGlow(next);
    localStorage.setItem('airnote-glow', next ? 'soft' : 'brilliant');
    if (!next) burstSparkles(evt, false);
    showToast(next ? '已切换为柔和护眼光效' : '✦ 已切换为璀璨琉璃光效');
  };

  const handleLogout = async () => {
    await workspace.flushPendingSave();
    setSearchOpen(false);
    setSecurityOpen(false);
    setSettingsOpen(false);
    setMobileScreen('notebooks');
    try {
      await authApi.logout();
    } catch {
      // Ignore network errors on logout and clear local session state
    }
    setUser(null);
    showToast('已安全退出 AirNote');
  };

  const handleRequireRelogin = (message: string) => {
    setSearchOpen(false);
    setSecurityOpen(false);
    setSettingsOpen(false);
    setMobileScreen('notebooks');
    setUser(null);
    showToast(message);
  };

  const handleSelectSearchPage = async (page: SearchResultItem) => {
    await workspace.jumpToPage(page.notebookId, page.sectionId, page.id);
    setMobileScreen('editor');
  };

  const rootClass = `airnote-root theme-${resolvedTheme} ${softGlow ? 'glow-soft' : ''}`;

  return (
    <div className={rootClass}>
      {/* Aurora Background Layer */}
      <div className="aurora-layer" aria-hidden="true">
        <div className="aurora-orb orb-1" />
        <div className="aurora-orb orb-2" />
        <div className="aurora-orb orb-3" />
        <span className="ambient-star" style={{ top: '10%', left: '15%', fontSize: 13 }}>
          ✦
        </span>
        <span
          className="ambient-star"
          style={{ top: '22%', right: '14%', fontSize: 11, animationDelay: '1s' }}
        >
          ✧
        </span>
        <span
          className="ambient-star"
          style={{ bottom: '18%', left: '26%', fontSize: 10, animationDelay: '0.6s' }}
        >
          ✦
        </span>
        <span
          className="ambient-star"
          style={{ top: '48%', right: '8%', fontSize: 14, animationDelay: '1.8s' }}
        >
          ✦
        </span>
        <span
          className="ambient-star"
          style={{ bottom: '12%', right: '32%', fontSize: 12, animationDelay: '2.4s' }}
        >
          ✧
        </span>
      </div>

      {checkingAuth ? (
        <main className="relative z-10 flex-1 flex items-center justify-center min-h-[100dvh]">
          <div className="crystal-card rounded-3xl px-8 py-6 flex items-center gap-3 animate-crystal">
            <BrandLogo size="sm" />
            <span className="text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>
              正在验证安全会话...
            </span>
          </div>
        </main>
      ) : !user ? (
        <LoginPage
          theme={theme}
          softGlow={softGlow}
          initialPortalInfo={portalInfo}
          onSetTheme={handleSetTheme}
          onInitialized={() => {
            setPortalInfo((prev) => (prev ? { ...prev, initialized: true } : prev));
          }}
          onAuthenticated={(authedUser) => {
            setPortalInfo((prev) => (prev ? { ...prev, initialized: true } : prev));
            setMobileScreen('notebooks');
            setUser(authedUser);
          }}
          onToast={showToast}
        />
      ) : workspace.loading ? (
        <main className="relative z-10 flex-1 flex items-center justify-center min-h-[100dvh]">
          <div className="crystal-card rounded-3xl px-8 py-6 flex items-center gap-3 animate-crystal">
            <BrandLogo size="sm" />
            <span className="text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>
              正在加载您的私密工作台...
            </span>
          </div>
        </main>
      ) : (
        <>
          <DesktopWorkspace
            user={user}
            workspace={workspace}
            softGlow={softGlow}
            onOpenSearch={() => setSearchOpen(true)}
            onOpenSecurity={() => setSecurityOpen(true)}
            onOpenSettings={() => setSettingsOpen(true)}
            onLogout={() => void handleLogout()}
            onToast={showToast}
          />
          <MobileWorkspace
            user={user}
            workspace={workspace}
            screen={mobileScreen}
            onScreenChange={setMobileScreen}
            softGlow={softGlow}
            onOpenSearch={() => setSearchOpen(true)}
            onOpenSecurity={() => setSecurityOpen(true)}
            onOpenSettings={() => setSettingsOpen(true)}
            onLogout={() => void handleLogout()}
            onToast={showToast}
          />
        </>
      )}

      {/* Global Modals */}
      {user && searchOpen && (
        <QuickSearchModal
          onClose={() => setSearchOpen(false)}
          onSelectPage={(p) => void handleSelectSearchPage(p)}
        />
      )}

      {user && user.mustChangePassword && (
        <ForceChangePasswordModal
          softGlow={softGlow}
          onUpdated={(updated) => setUser(updated)}
          onToast={showToast}
        />
      )}

      {user && securityOpen && (
        <SecurityModal
          user={user}
          softGlow={softGlow}
          onClose={() => setSecurityOpen(false)}
          onUserUpdated={(updated) => setUser(updated)}
          onToast={showToast}
        />
      )}

      {user && settingsOpen && (
        <SettingsModal
          currentUser={user}
          theme={theme}
          resolvedTheme={resolvedTheme}
          softGlow={softGlow}
          onSetTheme={handleSetTheme}
          onSetSoftGlow={handleSetSoftGlow}
          onUserUpdated={(updated) => setUser(updated)}
          onDataImported={() => workspace.reloadAll()}
          onRequireRelogin={handleRequireRelogin}
          onClose={() => setSettingsOpen(false)}
          onToast={showToast}
        />
      )}

      {user && workspace.remoteConflict && (
        <RemoteConflictModal
          conflict={workspace.remoteConflict}
          localPage={workspace.activePage}
          onLoadRemote={workspace.resolveConflictLoadRemote}
          onKeepLocal={workspace.resolveConflictKeepLocal}
          onToast={showToast}
        />
      )}

      {/* Toast */}
      {toast && (
        <div
          className="fixed bottom-6 right-6 z-50 px-4 py-2.5 rounded-2xl text-xs font-semibold text-white animate-crystal"
          style={{
            background: 'linear-gradient(135deg, rgba(30, 41, 82, 0.94), rgba(79, 70, 229, 0.94))',
            border: '1px solid rgba(255, 255, 255, 0.28)',
          }}
        >
          {toast}
        </div>
      )}
    </div>
  );
}
