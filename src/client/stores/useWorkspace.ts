import { useCallback, useEffect, useRef, useState } from 'react';
import {
  GEM_COLORS,
  type NotebookItem,
  type PageDetail,
  type PageSummary,
  type RealtimeTransport,
  type SectionItem,
  type WorkspaceEvent,
} from '@shared/types';
import { ApiError, eventsApi, getClientId, notesApi } from '@client/api/client';
import { pushAppNotification } from '@client/stores/notifications';

export type SyncStatus = 'synced' | 'dirty' | 'saving' | 'error';

export interface RemoteConflictState {
  kind: 'updated' | 'deleted';
  pageId: string;
  hasLocalChanges: boolean;
  serverPage: PageDetail | null;
  permanent?: boolean;
  detectedAt: number;
}

export function formatRelativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  const d = new Date(ts);
  const now = new Date();
  const hhmm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (d.toDateString() === now.toDateString()) return `今天 ${hhmm}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return `昨天 ${hhmm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function buildContentJsonFromText(text: string): string {
  if (!text) return '{"type":"doc","content":[]}';
  const paragraphs = text.split('\n').map((line) =>
    line
      ? { type: 'paragraph', content: [{ type: 'text', text: line }] }
      : { type: 'paragraph' },
  );
  return JSON.stringify({ type: 'doc', content: paragraphs });
}

interface PendingDraft {
  pageId: string;
  title: string;
  contentJson: string;
  contentText: string;
}

const WS_HEARTBEAT_MS = 25_000;
const WS_POLL_FALLBACK_MS = 30_000;
const WS_MAX_FAILURES_BEFORE_POLLING = 4;

export function useWorkspace(
  enabled: boolean,
  onToast: (msg: string) => void,
  realtimeTransport: RealtimeTransport = 'sse',
) {
  const [loading, setLoading] = useState(true);
  const [notebooks, setNotebooks] = useState<NotebookItem[]>([]);
  const [allSections, setAllSections] = useState<SectionItem[]>([]);
  const [sections, setSections] = useState<SectionItem[]>([]);
  const [pages, setPages] = useState<PageSummary[]>([]);
  const [pinnedPages, setPinnedPages] = useState<PageSummary[]>([]);
  const [trashPages, setTrashPages] = useState<PageSummary[]>([]);

  const [activeNotebookId, setActiveNotebookId] = useState<string | null>(null);
  const [activeSectionId, setActiveSectionId] = useState<string | null>(null);
  const [activePageId, setActivePageId] = useState<string | null>(null);
  const [activePage, setActivePage] = useState<PageDetail | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('synced');
  const [remoteRevision, setRemoteRevision] = useState(0);
  const [attachmentRevision, setAttachmentRevision] = useState(0);
  const [remoteConflict, setRemoteConflict] = useState<RemoteConflictState | null>(null);

  const pendingDraftRef = useRef<PendingDraft | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const savingInFlightRef = useRef(false);
  const baseUpdatedAtRef = useRef<{ pageId: string; updatedAt: number } | null>(null);
  const activeEditSourcesRef = useRef<Set<string>>(new Set());
  const sidebarRefreshTimerRef = useRef<number | null>(null);

  const activeNotebookIdRef = useRef(activeNotebookId);
  activeNotebookIdRef.current = activeNotebookId;
  const activeSectionIdRef = useRef(activeSectionId);
  activeSectionIdRef.current = activeSectionId;
  const activePageIdRef = useRef(activePageId);
  activePageIdRef.current = activePageId;
  const activePageRef = useRef(activePage);
  activePageRef.current = activePage;
  const syncStatusRef = useRef(syncStatus);
  syncStatusRef.current = syncStatus;
  const remoteConflictRef = useRef(remoteConflict);
  remoteConflictRef.current = remoteConflict;

  const isEditorActive = () => activeEditSourcesRef.current.size > 0;

  const setEditorActive = useCallback((source: string, active: boolean) => {
    if (active) {
      activeEditSourcesRef.current.add(source);
    } else {
      activeEditSourcesRef.current.delete(source);
    }
  }, []);

  const reportError = useCallback(
    (err: unknown, fallback: string) => {
      const detail = err instanceof ApiError ? err.message : fallback;
      onToast(detail);
      pushAppNotification({
        title: fallback,
        body: detail !== fallback ? detail : undefined,
        category: 'sync',
        severity: 'critical',
        dedupeKey: `sync:err:${fallback}`,
      });
    },
    [onToast],
  );

  const flushPendingSave = useCallback(async (options?: { force?: boolean }) => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const draft = pendingDraftRef.current;
    if (!draft) return;
    if (savingInFlightRef.current && !options?.force) return;

    pendingDraftRef.current = null;
    savingInFlightRef.current = true;
    setSyncStatus('saving');

    const expectedUpdatedAt =
      !options?.force && baseUpdatedAtRef.current?.pageId === draft.pageId
        ? baseUpdatedAtRef.current.updatedAt
        : undefined;

    try {
      const { page } = await notesApi.updatePage(draft.pageId, {
        title: draft.title,
        contentText: draft.contentText,
        contentJson: draft.contentJson,
        ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
      });
      if (baseUpdatedAtRef.current?.pageId === page.id || activePageIdRef.current === page.id) {
        baseUpdatedAtRef.current = { pageId: page.id, updatedAt: page.updatedAt };
      }
      setPages((prev) =>
        prev.map((p) =>
          p.id === page.id
            ? { ...p, title: page.title, preview: page.preview, updatedAt: page.updatedAt }
            : p,
        ),
      );
      setPinnedPages((prev) =>
        prev.map((p) =>
          p.id === page.id
            ? { ...p, title: page.title, preview: page.preview, updatedAt: page.updatedAt }
            : p,
        ),
      );
      setActivePage((prev) =>
        prev && prev.id === page.id ? { ...prev, updatedAt: page.updatedAt } : prev,
      );

      // If newer keystrokes queued while this request was in flight, schedule another flush
      if (pendingDraftRef.current) {
        setSyncStatus('dirty');
        if (saveTimerRef.current !== null) {
          window.clearTimeout(saveTimerRef.current);
        }
        saveTimerRef.current = window.setTimeout(() => {
          void flushPendingSave();
        }, 320);
      } else {
        setSyncStatus('synced');
      }
    } catch (err) {
      // Preserve unsaved draft so user never loses work
      if (!pendingDraftRef.current) {
        pendingDraftRef.current = draft;
      }
      if (err instanceof ApiError && err.status === 409 && err.code === 'PAGE_CONFLICT') {
        const serverPage =
          (err.details as { serverPage?: PageDetail } | undefined)?.serverPage ?? null;
        setSyncStatus('dirty');
        setRemoteConflict({
          kind: 'updated',
          pageId: draft.pageId,
          hasLocalChanges: true,
          serverPage,
          detectedAt: Date.now(),
        });
        pushAppNotification({
          title: '检测到多端编辑冲突',
          body: `页面「${draft.title || '无标题页面'}」已在其他设备更新，请选择保留版本`,
          category: 'sync',
          severity: 'critical',
          dedupeKey: `sync:conflict:${draft.pageId}`,
        });
      } else {
        setSyncStatus('error');
        const reason = err instanceof ApiError ? err.message : '网络或服务端暂时不可用';
        pushAppNotification({
          title: '云端同步保存失败',
          body: `页面「${draft.title || '无标题页面'}」暂未保存：${reason}`,
          category: 'sync',
          severity: 'critical',
          dedupeKey: `sync:save:${draft.pageId}`,
        });
      }
    } finally {
      savingInFlightRef.current = false;
    }
  }, []);

  const refreshGlobalMeta = useCallback(async () => {
    const [nbRes, allSecRes, pinRes, trashRes] = await Promise.all([
      notesApi.listNotebooks(),
      notesApi.listAllSections(),
      notesApi.listPinnedPages(),
      notesApi.listTrashPages(),
    ]);
    setNotebooks(nbRes.notebooks);
    setAllSections(allSecRes.sections);
    setPinnedPages(pinRes.pages);
    setTrashPages(trashRes.pages);
    return {
      notebooks: nbRes.notebooks,
      allSections: allSecRes.sections,
      pinnedPages: pinRes.pages,
      trashPages: trashRes.pages,
    };
  }, []);

  const loadPageDetail = useCallback(
    async (pageId: string | null) => {
      await flushPendingSave();
      setRemoteConflict(null);
      setActivePageId(pageId);
      if (!pageId) {
        baseUpdatedAtRef.current = null;
        setActivePage(null);
        setSyncStatus('synced');
        return null;
      }
      try {
        const { page } = await notesApi.getPage(pageId);
        baseUpdatedAtRef.current = { pageId: page.id, updatedAt: page.updatedAt };
        setActivePage(page);
        setSyncStatus('synced');
        return page;
      } catch (err) {
        reportError(err, '加载页面失败');
        return null;
      }
    },
    [flushPendingSave, reportError],
  );

  const loadSectionPages = useCallback(
    async (sectionId: string | null, preferredPageId?: string | null) => {
      await flushPendingSave();
      setActiveSectionId(sectionId);
      if (!sectionId) {
        setPages([]);
        setActivePageId(null);
        setActivePage(null);
        return [];
      }
      const { pages: nextPages } = await notesApi.listPages(sectionId);
      setPages(nextPages);
      const targetId =
        preferredPageId !== undefined
          ? preferredPageId
          : (nextPages[0]?.id ?? null);
      if (targetId && nextPages.some((p) => p.id === targetId)) {
        await loadPageDetail(targetId);
      } else {
        setActivePageId(null);
        setActivePage(null);
      }
      return nextPages;
    },
    [flushPendingSave, loadPageDetail],
  );

  const selectNotebook = useCallback(
    async (notebookId: string | null, preferredSectionId?: string | null, preferredPageId?: string | null) => {
      await flushPendingSave();
      setActiveNotebookId(notebookId);
      if (!notebookId) {
        setSections([]);
        setPages([]);
        setActiveSectionId(null);
        setActivePageId(null);
        setActivePage(null);
        return;
      }
      const { sections: nextSecs } = await notesApi.listSections(notebookId);
      setSections(nextSecs);
      const targetSecId =
        preferredSectionId && nextSecs.some((s) => s.id === preferredSectionId)
          ? preferredSectionId
          : (nextSecs[0]?.id ?? null);
      await loadSectionPages(targetSecId, preferredPageId);
    },
    [flushPendingSave, loadSectionPages],
  );

  // Initial load on authentication
  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    refreshGlobalMeta()
      .then(async ({ notebooks: nbs }) => {
        if (cancelled) return;
        if (nbs.length > 0) {
          await selectNotebook(nbs[0].id);
        } else {
          setSections([]);
          setPages([]);
          setActiveNotebookId(null);
          setActiveSectionId(null);
          setActivePageId(null);
          setActivePage(null);
        }
      })
      .catch((err) => {
        if (!cancelled) reportError(err, '加载工作台数据失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, refreshGlobalMeta, selectNotebook, reportError]);

  // Flush pending draft on unload
  useEffect(() => {
    const onBeforeUnload = () => {
      if (pendingDraftRef.current) {
        void flushPendingSave();
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [flushPendingSave]);

  const updateActivePageDraft = useCallback(
    (patch: { title?: string; contentJson?: string; contentText?: string }) => {
      setActivePage((prev) => {
        if (!prev) return prev;
        const nextTitle = patch.title ?? prev.title;
        const nextText = patch.contentText ?? prev.contentText;
        const nextJson =
          patch.contentJson ??
          (patch.contentText !== undefined
            ? buildContentJsonFromText(patch.contentText)
            : prev.contentJson);
        const preview = nextText.replace(/\s+/g, ' ').trim().slice(0, 120);

        pendingDraftRef.current = {
          pageId: prev.id,
          title: nextTitle,
          contentJson: nextJson,
          contentText: nextText,
        };
        setSyncStatus('dirty');

        if (saveTimerRef.current !== null) {
          window.clearTimeout(saveTimerRef.current);
        }
        saveTimerRef.current = window.setTimeout(() => {
          void flushPendingSave();
        }, 520);

        setPages((list) =>
          list.map((p) => (p.id === prev.id ? { ...p, title: nextTitle, preview } : p)),
        );
        setPinnedPages((list) =>
          list.map((p) => (p.id === prev.id ? { ...p, title: nextTitle, preview } : p)),
        );

        return {
          ...prev,
          title: nextTitle,
          contentJson: nextJson,
          contentText: nextText,
          preview,
        };
      });
    },
    [flushPendingSave],
  );

  // ==================== CRUD Actions ====================

  const createNotebook = useCallback(
    async (input?: { name?: string; icon?: string; color?: string }) => {
      try {
        const defaultName = input?.name?.trim() || `新笔记本 ${notebooks.length + 1}`;
        const color = input?.color || GEM_COLORS[notebooks.length % GEM_COLORS.length];
        const icon = input?.icon || '📓';
        const res = await notesApi.createNotebook({
          name: defaultName,
          icon,
          color,
          createDefaultSection: true,
        });
        await refreshGlobalMeta();
        await selectNotebook(res.notebook.id, res.defaultSection?.id ?? null, null);
        onToast(`✦ 已添加笔记本「${res.notebook.name}」`);
        return res;
      } catch (err) {
        reportError(err, '添加笔记本失败');
        return null;
      }
    },
    [notebooks.length, refreshGlobalMeta, selectNotebook, onToast, reportError],
  );

  const updateNotebook = useCallback(
    async (id: string, patch: { name?: string; icon?: string; color?: string }) => {
      try {
        const { notebook } = await notesApi.updateNotebook(id, patch);
        await refreshGlobalMeta();
        onToast(`✦ 已更新笔记本「${notebook.name}」`);
        return notebook;
      } catch (err) {
        reportError(err, '更新笔记本失败');
        return null;
      }
    },
    [refreshGlobalMeta, onToast, reportError],
  );

  const deleteNotebook = useCallback(
    async (id: string) => {
      try {
        await flushPendingSave();
        await notesApi.deleteNotebook(id);
        const { notebooks: nextNbs } = await refreshGlobalMeta();
        if (activeNotebookId === id) {
          await selectNotebook(nextNbs[0]?.id ?? null);
        }
        onToast('已删除笔记本');
        return true;
      } catch (err) {
        reportError(err, '删除笔记本失败');
        return false;
      }
    },
    [activeNotebookId, flushPendingSave, refreshGlobalMeta, selectNotebook, onToast, reportError],
  );

  const createSection = useCallback(
    async (notebookId: string, input?: { name?: string; color?: string }) => {
      try {
        const nbSections = allSections.filter((s) => s.notebookId === notebookId);
        const name = input?.name?.trim() || `新分区 ${nbSections.length + 1}`;
        const color = input?.color || GEM_COLORS[nbSections.length % GEM_COLORS.length];
        const { section } = await notesApi.createSection(notebookId, { name, color });
        await refreshGlobalMeta();
        if (activeNotebookId === notebookId) {
          const { sections: nextSecs } = await notesApi.listSections(notebookId);
          setSections(nextSecs);
          await loadSectionPages(section.id, null);
        }
        onToast(`✦ 已添加分区「${section.name}」`);
        return section;
      } catch (err) {
        reportError(err, '添加分区失败');
        return null;
      }
    },
    [allSections, activeNotebookId, refreshGlobalMeta, loadSectionPages, onToast, reportError],
  );

  const updateSection = useCallback(
    async (id: string, patch: { name?: string; color?: string }) => {
      try {
        const { section } = await notesApi.updateSection(id, patch);
        await refreshGlobalMeta();
        if (activeNotebookId) {
          const { sections: nextSecs } = await notesApi.listSections(activeNotebookId);
          setSections(nextSecs);
        }
        setActivePage((prev) =>
          prev && prev.sectionId === id
            ? { ...prev, sectionName: section.name, sectionColor: section.color }
            : prev,
        );
        onToast(`✦ 已更新分区「${section.name}」`);
        return section;
      } catch (err) {
        reportError(err, '更新分区失败');
        return null;
      }
    },
    [activeNotebookId, refreshGlobalMeta, onToast, reportError],
  );

  const deleteSection = useCallback(
    async (id: string) => {
      try {
        await flushPendingSave();
        await notesApi.deleteSection(id);
        await refreshGlobalMeta();
        if (activeNotebookId) {
          const { sections: nextSecs } = await notesApi.listSections(activeNotebookId);
          setSections(nextSecs);
          if (activeSectionId === id) {
            await loadSectionPages(nextSecs[0]?.id ?? null);
          }
        }
        onToast('已删除分区');
        return true;
      } catch (err) {
        reportError(err, '删除分区失败');
        return false;
      }
    },
    [activeNotebookId, activeSectionId, flushPendingSave, refreshGlobalMeta, loadSectionPages, onToast, reportError],
  );

  const reorderSections = useCallback(
    async (notebookId: string, orderedIds: string[]) => {
      // Optimistic local update for snappy drag-and-drop
      setSections((prev) => {
        const byId = new Map(prev.map((s) => [s.id, s]));
        const next: SectionItem[] = [];
        for (const id of orderedIds) {
          const item = byId.get(id);
          if (item) next.push(item);
        }
        for (const s of prev) {
          if (!orderedIds.includes(s.id)) next.push(s);
        }
        return next;
      });
      try {
        const res = await notesApi.reorderSections(notebookId, orderedIds);
        setSections(res.sections);
        await refreshGlobalMeta();
      } catch (err) {
        reportError(err, '调整分区顺序失败');
        const { sections: fresh } = await notesApi.listSections(notebookId).catch(() => ({ sections: [] }));
        if (fresh.length > 0) setSections(fresh);
      }
    },
    [refreshGlobalMeta, reportError],
  );

  const createPage = useCallback(
    async (sectionId: string, parentPageId: string | null = null) => {
      try {
        await flushPendingSave();
        // Strictly empty title & empty body — placeholders render via input/textarea placeholder
        const { page } = await notesApi.createPage(sectionId, {
          title: '',
          parentPageId,
        });
        await refreshGlobalMeta();
        if (activeNotebookId) {
          const { sections: nextSecs } = await notesApi.listSections(activeNotebookId);
          setSections(nextSecs);
        }
        const { pages: nextPages } = await notesApi.listPages(sectionId);
        setActiveSectionId(sectionId);
        setPages(nextPages);
        setRemoteConflict(null);
        baseUpdatedAtRef.current = { pageId: page.id, updatedAt: page.updatedAt };
        setActivePageId(page.id);
        setActivePage(page);
        setSyncStatus('synced');
        onToast(parentPageId ? '✦ 已添加子页面' : '✦ 已添加页面');
        return page;
      } catch (err) {
        reportError(err, '添加页面失败');
        return null;
      }
    },
    [activeNotebookId, flushPendingSave, refreshGlobalMeta, onToast, reportError],
  );

  const togglePinPage = useCallback(
    async (pageId: string, nextPinned: boolean) => {
      try {
        const { page } = await notesApi.updatePage(pageId, { isPinned: nextPinned });
        if (baseUpdatedAtRef.current?.pageId === pageId) {
          baseUpdatedAtRef.current = { pageId: page.id, updatedAt: page.updatedAt };
        }
        setPages((prev) =>
          prev.map((p) =>
            p.id === pageId ? { ...p, isPinned: page.isPinned, updatedAt: page.updatedAt } : p,
          ),
        );
        setActivePage((prev) =>
          prev && prev.id === pageId
            ? { ...prev, isPinned: page.isPinned, updatedAt: page.updatedAt }
            : prev,
        );
        const { pages: nextPinnedList } = await notesApi.listPinnedPages();
        setPinnedPages(nextPinnedList);
        onToast(page.isPinned ? '★ 已星标置顶' : '已取消星标置顶');
        return page;
      } catch (err) {
        reportError(err, '切换星标状态失败');
        return null;
      }
    },
    [onToast, reportError],
  );

  const movePageToSection = useCallback(
    async (pageId: string, targetSectionId: string) => {
      try {
        await flushPendingSave();
        const { page } = await notesApi.updatePage(pageId, { sectionId: targetSectionId });
        await refreshGlobalMeta();
        if (activeNotebookId) {
          const { sections: nextSecs } = await notesApi.listSections(activeNotebookId);
          setSections(nextSecs);
        }
        if (activeSectionId) {
          const { pages: nextPages } = await notesApi.listPages(activeSectionId);
          setPages(nextPages);
          if (activePageId === pageId && activeSectionId !== targetSectionId) {
            await loadPageDetail(nextPages[0]?.id ?? null);
          }
        }
        onToast(`✦ 已移动至「${page.sectionName || '目标分区'}」`);
        return page;
      } catch (err) {
        reportError(err, '移动页面失败');
        return null;
      }
    },
    [activeNotebookId, activeSectionId, activePageId, flushPendingSave, refreshGlobalMeta, loadPageDetail, onToast, reportError],
  );

  const softDeletePage = useCallback(
    async (pageId: string) => {
      try {
        await flushPendingSave();
        await notesApi.deletePage(pageId, false);
        await refreshGlobalMeta();
        if (activeNotebookId) {
          const { sections: nextSecs } = await notesApi.listSections(activeNotebookId);
          setSections(nextSecs);
        }
        if (activeSectionId) {
          const { pages: nextPages } = await notesApi.listPages(activeSectionId);
          setPages(nextPages);
          if (activePageId === pageId) {
            await loadPageDetail(nextPages[0]?.id ?? null);
          }
        } else if (activePageId === pageId) {
          setActivePageId(null);
          setActivePage(null);
        }
        onToast('已移至回收站');
        return true;
      } catch (err) {
        reportError(err, '删除页面失败');
        return false;
      }
    },
    [activeNotebookId, activeSectionId, activePageId, flushPendingSave, refreshGlobalMeta, loadPageDetail, onToast, reportError],
  );

  const restorePage = useCallback(
    async (pageId: string) => {
      try {
        const { page } = await notesApi.updatePage(pageId, { isDeleted: false });
        await refreshGlobalMeta();
        if (activeNotebookId) {
          const { sections: nextSecs } = await notesApi.listSections(activeNotebookId);
          setSections(nextSecs);
        }
        if (activeSectionId === page.sectionId) {
          const { pages: nextPages } = await notesApi.listPages(activeSectionId);
          setPages(nextPages);
        }
        onToast(`✦ 已恢复「${page.title || '无标题页面'}」`);
        return page;
      } catch (err) {
        reportError(err, '恢复页面失败');
        return null;
      }
    },
    [activeNotebookId, activeSectionId, refreshGlobalMeta, onToast, reportError],
  );

  const permanentDeletePage = useCallback(
    async (pageId: string) => {
      try {
        await notesApi.deletePage(pageId, true);
        await refreshGlobalMeta();
        onToast('已彻底删除页面');
        return true;
      } catch (err) {
        reportError(err, '彻底删除失败');
        return false;
      }
    },
    [refreshGlobalMeta, onToast, reportError],
  );

  const emptyTrash = useCallback(async () => {
    try {
      const res = await notesApi.emptyTrash();
      await refreshGlobalMeta();
      onToast(`已清空回收站（共 ${res.deletedCount} 页）`);
      return true;
    } catch (err) {
      reportError(err, '清空回收站失败');
      return false;
    }
  }, [refreshGlobalMeta, onToast, reportError]);

  const reorderPages = useCallback(
    async (sectionId: string, orderedIds: string[]) => {
      // Optimistic local update for snappy drag-and-drop
      setPages((prev) => {
        const byId = new Map(prev.map((p) => [p.id, p]));
        const next: PageSummary[] = [];
        for (const id of orderedIds) {
          const item = byId.get(id);
          if (item) next.push(item);
        }
        for (const p of prev) {
          if (!orderedIds.includes(p.id)) next.push(p);
        }
        return next;
      });
      try {
        const res = await notesApi.reorderPages(sectionId, orderedIds);
        setPages(res.pages);
      } catch (err) {
        reportError(err, '调整页面顺序失败');
        const { pages: fresh } = await notesApi.listPages(sectionId).catch(() => ({ pages: [] }));
        setPages(fresh);
      }
    },
    [reportError],
  );

  // ==================== Multi-device Realtime Sync (SSE) ====================

  const applyRemotePageDetail = useCallback((serverPage: PageDetail, notifyToast?: string) => {
    baseUpdatedAtRef.current = { pageId: serverPage.id, updatedAt: serverPage.updatedAt };
    setActivePage(serverPage);
    setPages((prev) =>
      prev.map((p) =>
        p.id === serverPage.id
          ? {
              ...p,
              title: serverPage.title,
              preview: serverPage.preview,
              isPinned: serverPage.isPinned,
              sectionId: serverPage.sectionId,
              notebookId: serverPage.notebookId,
              updatedAt: serverPage.updatedAt,
            }
          : p,
      ),
    );
    setPinnedPages((prev) =>
      prev.map((p) =>
        p.id === serverPage.id
          ? {
              ...p,
              title: serverPage.title,
              preview: serverPage.preview,
              isPinned: serverPage.isPinned,
              updatedAt: serverPage.updatedAt,
            }
          : p,
      ),
    );
    setSyncStatus('synced');
    setRemoteRevision((v) => v + 1);
    setAttachmentRevision((v) => v + 1);
    if (notifyToast) {
      onToast(notifyToast);
    }
  }, [onToast]);

  const syncSidebarQuietly = useCallback(async () => {
    try {
      const { notebooks: nextNbs, allSections: nextAllSecs } = await refreshGlobalMeta();
      const curNbId = activeNotebookIdRef.current;
      const curSecId = activeSectionIdRef.current;
      const draft = pendingDraftRef.current;

      const nbStillExists = curNbId && nextNbs.some((n) => n.id === curNbId);
      if (nbStillExists) {
        const { sections: nextSecs } = await notesApi.listSections(curNbId);
        setSections(nextSecs);
        const secStillExists = curSecId && nextSecs.some((s) => s.id === curSecId);
        if (secStillExists) {
          const { pages: nextPages } = await notesApi.listPages(curSecId);
          setPages(
            draft
              ? nextPages.map((p) =>
                  p.id === draft.pageId
                    ? {
                        ...p,
                        title: draft.title,
                        preview: draft.contentText.replace(/\s+/g, ' ').trim().slice(0, 120),
                      }
                    : p,
                )
              : nextPages,
          );
        } else if (curSecId && !draft && !isEditorActive()) {
          const fallbackSecId = nextSecs[0]?.id ?? null;
          setActiveSectionId(fallbackSecId);
          if (fallbackSecId) {
            const { pages: fallbackPages } = await notesApi.listPages(fallbackSecId);
            setPages(fallbackPages);
            const fallbackPageId = fallbackPages[0]?.id ?? null;
            if (fallbackPageId) {
              const { page } = await notesApi.getPage(fallbackPageId);
              baseUpdatedAtRef.current = { pageId: page.id, updatedAt: page.updatedAt };
              setActivePageId(page.id);
              setActivePage(page);
              setSyncStatus('synced');
            } else {
              baseUpdatedAtRef.current = null;
              setActivePageId(null);
              setActivePage(null);
            }
          } else {
            setPages([]);
            baseUpdatedAtRef.current = null;
            setActivePageId(null);
            setActivePage(null);
          }
        }
      } else if (curNbId && !draft && !isEditorActive()) {
        const fallbackNbId = nextNbs[0]?.id ?? null;
        if (fallbackNbId) {
          await selectNotebook(fallbackNbId);
        } else {
          setActiveNotebookId(null);
          setSections([]);
          setActiveSectionId(null);
          setPages([]);
          baseUpdatedAtRef.current = null;
          setActivePageId(null);
          setActivePage(null);
        }
      }

      // Sync section name/color on activePage if renamed on another device
      const curPage = activePageRef.current;
      if (curPage) {
        const matchedSec = nextAllSecs.find((s) => s.id === curPage.sectionId);
        if (
          matchedSec &&
          (matchedSec.name !== curPage.sectionName || matchedSec.color !== curPage.sectionColor)
        ) {
          setActivePage((prev) =>
            prev && prev.sectionId === matchedSec.id
              ? { ...prev, sectionName: matchedSec.name, sectionColor: matchedSec.color }
              : prev,
          );
        }
      }
    } catch {
      // Quietly ignore transient network hiccups during background refresh
    }
  }, [refreshGlobalMeta, selectNotebook]);

  const scheduleSidebarRefresh = useCallback(() => {
    if (sidebarRefreshTimerRef.current !== null) {
      window.clearTimeout(sidebarRefreshTimerRef.current);
    }
    sidebarRefreshTimerRef.current = window.setTimeout(() => {
      sidebarRefreshTimerRef.current = null;
      void syncSidebarQuietly();
    }, 180);
  }, [syncSidebarQuietly]);

  const handleRemoteActivePageDeleted = useCallback(
    async (pageId: string, permanent?: boolean) => {
      if (activePageIdRef.current !== pageId) return;
      const hasLocalChanges =
        pendingDraftRef.current !== null ||
        syncStatusRef.current === 'dirty' ||
        syncStatusRef.current === 'saving' ||
        syncStatusRef.current === 'error';
      const conservativeBlocked =
        hasLocalChanges || isEditorActive() || remoteConflictRef.current !== null;

      if (conservativeBlocked) {
        if (saveTimerRef.current !== null) {
          window.clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        setRemoteConflict({
          kind: 'deleted',
          pageId,
          hasLocalChanges,
          serverPage: null,
          permanent,
          detectedAt: Date.now(),
        });
        pushAppNotification({
          title: '检测到页面在另一设备被删除',
          body: `当前页面「${activePageRef.current?.title || '无标题页面'}」已在其他设备${permanent ? '彻底删除' : '移至回收站'}`,
          category: 'sync',
          severity: 'critical',
          dedupeKey: `sync:conflict-deleted:${pageId}`,
        });
        return;
      }

      await syncSidebarQuietly();
      if (activePageIdRef.current !== pageId) return;
      const curSecId = activeSectionIdRef.current;
      if (curSecId) {
        const { pages: nextPages } = await notesApi.listPages(curSecId).catch(() => ({ pages: [] }));
        setPages(nextPages);
        const nextId = nextPages[0]?.id ?? null;
        if (nextId) {
          await loadPageDetail(nextId);
        } else {
          baseUpdatedAtRef.current = null;
          setActivePageId(null);
          setActivePage(null);
        }
      } else {
        baseUpdatedAtRef.current = null;
        setActivePageId(null);
        setActivePage(null);
      }
      onToast(permanent ? '当前页面已在其他设备被彻底删除' : '当前页面已在其他设备移至回收站');
    },
    [loadPageDetail, onToast, syncSidebarQuietly],
  );

  const checkActivePageRemoteUpdate = useCallback(
    async (targetPageId?: string | null, hintUpdatedAt?: number) => {
      const pageId = targetPageId ?? activePageIdRef.current;
      if (!pageId || activePageIdRef.current !== pageId) return;

      if (
        hintUpdatedAt !== undefined &&
        baseUpdatedAtRef.current?.pageId === pageId &&
        hintUpdatedAt <= baseUpdatedAtRef.current.updatedAt
      ) {
        return;
      }

      let serverPage: PageDetail;
      try {
        const res = await notesApi.getPage(pageId);
        serverPage = res.page;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          await handleRemoteActivePageDeleted(pageId, true);
        }
        return;
      }

      // User may have switched pages while fetching
      if (activePageIdRef.current !== pageId) return;

      if (serverPage.isDeleted) {
        await handleRemoteActivePageDeleted(pageId, false);
        return;
      }

      if (
        baseUpdatedAtRef.current?.pageId === pageId &&
        serverPage.updatedAt <= baseUpdatedAtRef.current.updatedAt
      ) {
        return;
      }

      const current = activePageRef.current;
      const contentChanged =
        !current ||
        serverPage.title !== current.title ||
        serverPage.contentJson !== current.contentJson ||
        serverPage.contentText !== current.contentText;

      if (!contentChanged) {
        // Only metadata (pin/section/updatedAt) changed — sync silently without interrupting
        baseUpdatedAtRef.current = { pageId: serverPage.id, updatedAt: serverPage.updatedAt };
        setActivePage((prev) =>
          prev && prev.id === serverPage.id
            ? {
                ...prev,
                isPinned: serverPage.isPinned,
                sectionId: serverPage.sectionId,
                notebookId: serverPage.notebookId,
                sectionName: serverPage.sectionName ?? prev.sectionName,
                sectionColor: serverPage.sectionColor ?? prev.sectionColor,
                updatedAt: serverPage.updatedAt,
              }
            : prev,
        );
        return;
      }

      const hasLocalChanges =
        pendingDraftRef.current !== null ||
        syncStatusRef.current === 'dirty' ||
        syncStatusRef.current === 'saving' ||
        syncStatusRef.current === 'error';

      const conservativeBlocked =
        hasLocalChanges || isEditorActive() || remoteConflictRef.current !== null;

      if (!conservativeBlocked) {
        applyRemotePageDetail(serverPage, '✦ 已实时同步其他设备的最新内容');
        return;
      }

      // Conservative mode: pause auto-save and ask the user via modal
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      setRemoteConflict((prev) => ({
        kind: 'updated',
        pageId: serverPage.id,
        hasLocalChanges: (prev?.pageId === serverPage.id ? prev.hasLocalChanges : false) || hasLocalChanges,
        serverPage,
        detectedAt: Date.now(),
      }));
      pushAppNotification({
        title: '检测到多端编辑冲突',
        body: `页面「${serverPage.title || '无标题页面'}」在其他设备被修改，请确认处理方式`,
        category: 'sync',
        severity: 'critical',
        dedupeKey: `sync:conflict:${serverPage.id}`,
      });
    },
    [applyRemotePageDetail, handleRemoteActivePageDeleted],
  );

  const resolveConflictLoadRemote = useCallback(async () => {
    const conflict = remoteConflictRef.current;
    if (!conflict) return;

    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    pendingDraftRef.current = null;
    setRemoteConflict(null);

    if (conflict.kind === 'deleted') {
      await syncSidebarQuietly();
      const curSecId = activeSectionIdRef.current;
      if (curSecId) {
        const { pages: nextPages } = await notesApi.listPages(curSecId).catch(() => ({ pages: [] }));
        setPages(nextPages);
        const nextId = nextPages[0]?.id ?? null;
        if (nextId) {
          await loadPageDetail(nextId);
        } else {
          baseUpdatedAtRef.current = null;
          setActivePageId(null);
          setActivePage(null);
          setSyncStatus('synced');
        }
      } else {
        baseUpdatedAtRef.current = null;
        setActivePageId(null);
        setActivePage(null);
        setSyncStatus('synced');
      }
      onToast('已关闭被删除的页面');
      return;
    }

    // Fetch freshest copy in case another update happened while modal was open
    let latestPage = conflict.serverPage;
    try {
      const res = await notesApi.getPage(conflict.pageId);
      latestPage = res.page;
    } catch {
      // fallback to conflict.serverPage
    }

    if (latestPage && activePageIdRef.current === latestPage.id) {
      applyRemotePageDetail(latestPage, '✦ 已加载其他设备的最新版本');
      scheduleSidebarRefresh();
    }
  }, [applyRemotePageDetail, loadPageDetail, onToast, scheduleSidebarRefresh, syncSidebarQuietly]);

  const resolveConflictKeepLocal = useCallback(async () => {
    const conflict = remoteConflictRef.current;
    if (!conflict) return;
    setRemoteConflict(null);

    if (conflict.kind === 'deleted') {
      return;
    }

    if (!conflict.hasLocalChanges) {
      // User had focus in editor with no local edits and chose to defer update for now.
      // baseUpdatedAtRef remains unchanged so any later save will re-check for conflict.
      return;
    }

    const cur = activePageRef.current;
    if (!cur || cur.id !== conflict.pageId) return;

    pendingDraftRef.current = {
      pageId: cur.id,
      title: cur.title,
      contentJson: cur.contentJson,
      contentText: cur.contentText,
    };
    await flushPendingSave({ force: true });
    if (syncStatusRef.current === 'synced') {
      onToast('✦ 已保留本地修改并覆盖云端');
    }
  }, [flushPendingSave, onToast]);

  // Subscribe to realtime events (SSE on Node/Docker, WebSocket Hibernation on Cloudflare)
  // & catch up on reconnect / visibility restore
  useEffect(() => {
    if (!enabled) return;

    const myClientId = getClientId();
    let hasConnectedOnce = false;
    let needsCatchUp = false;
    let disposed = false;

    const catchUp = () => {
      scheduleSidebarRefresh();
      void checkActivePageRemoteUpdate();
    };

    const onConnected = () => {
      if (hasConnectedOnce && needsCatchUp) {
        needsCatchUp = false;
        catchUp();
      }
      hasConnectedOnce = true;
    };

    const onDisconnected = () => {
      if (hasConnectedOnce) {
        needsCatchUp = true;
      }
    };

    const handleWorkspaceEvent = (event: WorkspaceEvent) => {
      if (event.sourceClientId && event.sourceClientId === myClientId) {
        return;
      }

      switch (event.type) {
        case 'page.updated':
          scheduleSidebarRefresh();
          if (event.pageId && event.pageId === activePageIdRef.current) {
            void checkActivePageRemoteUpdate(event.pageId, event.updatedAt);
          }
          break;
        case 'page.deleted':
          scheduleSidebarRefresh();
          if (event.pageId && event.pageId === activePageIdRef.current) {
            void handleRemoteActivePageDeleted(event.pageId, event.permanent);
          }
          break;
        case 'attachment.changed':
          if (event.pageId && event.pageId === activePageIdRef.current) {
            setAttachmentRevision((v) => v + 1);
          }
          break;
        case 'page.created':
        case 'pages.reordered':
        case 'section.changed':
        case 'notebook.changed':
          scheduleSidebarRefresh();
          break;
        case 'workspace.reload':
          catchUp();
          break;
      }
    };

    const cleanups: Array<() => void> = [];

    if (realtimeTransport === 'ws' && typeof WebSocket !== 'undefined') {
      // Cloudflare: WebSocket Hibernation。'ping' 由边缘自动答复 'pong'，不唤醒 DO。
      let ws: WebSocket | null = null;
      let heartbeatTimer: number | null = null;
      let reconnectTimer: number | null = null;
      let pollTimer: number | null = null;
      let failedAttempts = 0;

      const stopHeartbeat = () => {
        if (heartbeatTimer !== null) {
          window.clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
      };

      const startPollingFallback = () => {
        // 连续握手失败（如企业代理拦截 WebSocket）：降级为轻量轮询，绝不在 DO 侧回退 SSE
        if (pollTimer !== null) return;
        pollTimer = window.setInterval(() => {
          if (document.visibilityState === 'visible') catchUp();
        }, WS_POLL_FALLBACK_MS);
      };

      const scheduleReconnect = () => {
        if (disposed || reconnectTimer !== null) return;
        failedAttempts += 1;
        if (failedAttempts >= WS_MAX_FAILURES_BEFORE_POLLING) startPollingFallback();
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(failedAttempts, 5)) + Math.random() * 500;
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, delay);
      };

      const connect = () => {
        if (disposed) return;
        let opened = false;
        const socket = new WebSocket(eventsApi.getWsUrl());
        ws = socket;

        socket.addEventListener('open', () => {
          opened = true;
          stopHeartbeat();
          heartbeatTimer = window.setInterval(() => {
            if (socket.readyState === WebSocket.OPEN) socket.send('ping');
          }, WS_HEARTBEAT_MS);
        });

        socket.addEventListener('message', (msg: MessageEvent) => {
          if (typeof msg.data !== 'string' || msg.data === 'pong') return;
          let payload: { kind?: string; event?: WorkspaceEvent };
          try {
            payload = JSON.parse(msg.data) as typeof payload;
          } catch {
            return;
          }
          if (payload.kind === 'connected') {
            failedAttempts = 0;
            if (pollTimer !== null) {
              window.clearInterval(pollTimer);
              pollTimer = null;
            }
            onConnected();
          } else if (payload.kind === 'workspace' && payload.event) {
            handleWorkspaceEvent(payload.event);
          }
        });

        socket.addEventListener('close', (evt: CloseEvent) => {
          stopHeartbeat();
          if (ws === socket) ws = null;
          if (disposed) return;
          onDisconnected();
          // 4001 会话已吊销 / 4003 账号停用：不再重连，交由下一次 API 401 处理登出
          if (evt.code === 4001 || evt.code === 4003) return;
          if (!opened) {
            scheduleReconnect();
          } else {
            failedAttempts = 0;
            scheduleReconnect();
          }
        });
      };

      connect();
      cleanups.push(() => {
        stopHeartbeat();
        if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
        if (pollTimer !== null) window.clearInterval(pollTimer);
        ws?.close(1000, 'client closed');
        ws = null;
      });
    } else if (typeof EventSource !== 'undefined') {
      const es = new EventSource(eventsApi.getStreamUrl(), { withCredentials: true });

      const onWorkspaceEvent = (msg: MessageEvent) => {
        let event: WorkspaceEvent;
        try {
          event = JSON.parse(String(msg.data)) as WorkspaceEvent;
        } catch {
          return;
        }
        handleWorkspaceEvent(event);
      };

      es.addEventListener('connected', onConnected);
      es.addEventListener('workspace', onWorkspaceEvent);
      es.addEventListener('error', onDisconnected);
      cleanups.push(() => {
        es.removeEventListener('connected', onConnected);
        es.removeEventListener('workspace', onWorkspaceEvent);
        es.removeEventListener('error', onDisconnected);
        es.close();
      });
    } else {
      return;
    }

    let wasHidden = document.visibilityState === 'hidden';
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        wasHidden = true;
        return;
      }
      if (wasHidden && document.visibilityState === 'visible') {
        wasHidden = false;
        catchUp();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      disposed = true;
      for (const fn of cleanups) fn();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (sidebarRefreshTimerRef.current !== null) {
        window.clearTimeout(sidebarRefreshTimerRef.current);
        sidebarRefreshTimerRef.current = null;
      }
    };
  }, [
    enabled,
    realtimeTransport,
    checkActivePageRemoteUpdate,
    handleRemoteActivePageDeleted,
    scheduleSidebarRefresh,
  ]);

  const reloadAll = useCallback(async () => {
    try {
      const { notebooks: nbs } = await refreshGlobalMeta();
      const targetNbId =
        activeNotebookId && nbs.some((n) => n.id === activeNotebookId)
          ? activeNotebookId
          : (nbs[0]?.id ?? null);
      await selectNotebook(targetNbId);
    } catch (err) {
      reportError(err, '刷新工作台数据失败');
    }
  }, [activeNotebookId, refreshGlobalMeta, selectNotebook, reportError]);

  const jumpToPage = useCallback(
    async (notebookId: string, sectionId: string, pageId: string) => {
      await flushPendingSave();
      if (notebookId !== activeNotebookId) {
        await selectNotebook(notebookId, sectionId, pageId);
      } else if (sectionId !== activeSectionId) {
        await loadSectionPages(sectionId, pageId);
      } else {
        await loadPageDetail(pageId);
      }
    },
    [activeNotebookId, activeSectionId, flushPendingSave, selectNotebook, loadSectionPages, loadPageDetail],
  );

  const activeNotebook = notebooks.find((n) => n.id === activeNotebookId) ?? null;
  const activeSection = sections.find((s) => s.id === activeSectionId) ?? null;

  return {
    loading,
    notebooks,
    allSections,
    sections,
    pages,
    pinnedPages,
    trashPages,
    activeNotebookId,
    activeSectionId,
    activePageId,
    activeNotebook,
    activeSection,
    activePage,
    syncStatus,
    remoteRevision,
    attachmentRevision,
    remoteConflict,
    setEditorActive,
    resolveConflictLoadRemote,
    resolveConflictKeepLocal,
    selectNotebook,
    loadSectionPages,
    loadPageDetail,
    jumpToPage,
    updateActivePageDraft,
    flushPendingSave,
    createNotebook,
    updateNotebook,
    deleteNotebook,
    createSection,
    updateSection,
    deleteSection,
    reorderSections,
    createPage,
    togglePinPage,
    movePageToSection,
    softDeletePage,
    restorePage,
    permanentDeletePage,
    emptyTrash,
    reorderPages,
    reloadAll,
  };
}

export type WorkspaceController = ReturnType<typeof useWorkspace>;
