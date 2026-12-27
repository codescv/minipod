/**
 * OPML Import checklist dialog (`DESIGN.md` §4.2, §4.7).
 */
import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import type { OpmlCandidate } from '@minipod/core';
import { useRouteStore } from '../../app/routes';
import { Button, Dialog } from '../../components/m3';
import { useHost } from '../../host/HostContext';
import { useT } from '../../i18n';
import { ERROR_SNACKBAR_DURATION_MS, extractErrorMessage } from '../../lib/errors';
import { showSnackbar } from '../../stores/snackbar';

interface PreloadedOpmlState {
  readonly xml: string | null;
  setXml(xml: string | null): void;
}

const usePreloadedOpmlStore = create<PreloadedOpmlState>()((set) => ({
  xml: null,
  setXml: (xml) => set({ xml }),
}));

export function openOpmlImportWithXml(xml: string): void {
  usePreloadedOpmlStore.getState().setXml(xml);
  useRouteStore.getState().setOpmlImportOpen(true);
}

export function OpmlImport() {
  const host = useHost();
  const t = useT();

  const open = useRouteStore((s) => s.opmlImportOpen);
  const setOpen = useRouteStore((s) => s.setOpmlImportOpen);

  const preloadedXml = usePreloadedOpmlStore((s) => s.xml);
  const setPreloadedXml = usePreloadedOpmlStore((s) => s.setXml);

  const [xmlText, setXmlText] = useState('');
  const [candidates, setCandidates] = useState<readonly OpmlCandidate[]>([]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [parsedOnce, setParsedOnce] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const parsingRef = useRef(false);
  const importingRef = useRef(false);
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const parseOpmlText = async (raw: string) => {
    if (!raw.trim() || parsingRef.current || importingRef.current) return;
    const session = sessionRef.current;
    parsingRef.current = true;
    setParsing(true);
    setErrorMsg(null);
    try {
      const list = await host.feeds.importOpml(raw);
      if (!mountedRef.current || session !== sessionRef.current) return;
      setCandidates(list);
      setSelected(new Set(list.map((c) => c.xmlUrl)));
      setParsedOnce(true);
    } catch (err) {
      const msg = extractErrorMessage(err, t('opml.parseFailed'));
      if (mountedRef.current && session === sessionRef.current) {
        setErrorMsg(msg);
        showSnackbar(msg, { tone: 'error', durationMs: ERROR_SNACKBAR_DURATION_MS });
      }
    } finally {
      if (session === sessionRef.current) {
        parsingRef.current = false;
        if (mountedRef.current) setParsing(false);
      }
    }
  };

  useEffect(() => {
    sessionRef.current += 1;
    parsingRef.current = false;
    setParsing(false);
    if (!open) {
      setXmlText('');
      setCandidates([]);
      setSelected(new Set());
      setParsedOnce(false);
      setErrorMsg(null);
      return;
    }
    setErrorMsg(null);
  }, [open]);

  useEffect(() => {
    if (!open || !preloadedXml) return;
    const text = preloadedXml;
    setPreloadedXml(null);
    setXmlText(text);
    void parseOpmlText(text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, preloadedXml]);

  const toggleUrl = (url: string) => {
    if (importingRef.current || parsingRef.current) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(url)) next.delete(url);
      else next.add(url);
      return next;
    });
    if (errorMsg) setErrorMsg(null);
  };

  const handleImport = async () => {
    if (selected.size === 0 || importingRef.current || parsingRef.current) return;
    const session = sessionRef.current;
    importingRef.current = true;
    setImporting(true);
    setErrorMsg(null);
    try {
      const res = await host.feeds.subscribeMany(Array.from(selected));
      if (!mountedRef.current || session !== sessionRef.current) return;
      if (res.failed.length > 0) {
        const firstReason = extractErrorMessage(
          res.failed[0]?.error?.message,
          t('opml.importFailed'),
        );
        const msg =
          res.added > 0
            ? t('opml.importPartialFailed', {
                added: res.added,
                failed: res.failed.length,
                reason: firstReason,
              })
            : res.failed.length === 1
              ? firstReason
              : t('opml.importMultipleFailed', {
                  failed: res.failed.length,
                  reason: firstReason,
                });
        if (res.added > 0) {
          const failedUrls = new Set(res.failed.map((f) => f.url));
          setSelected(failedUrls);
        }
        setErrorMsg(msg);
        showSnackbar(msg, { tone: 'error', durationMs: ERROR_SNACKBAR_DURATION_MS });
        return;
      }
      showSnackbar(t('opml.importedSnack', { added: res.added }));
      setOpen(false);
    } catch (err) {
      const msg = extractErrorMessage(err, t('opml.importFailed'));
      if (mountedRef.current && session === sessionRef.current) {
        setErrorMsg(msg);
        showSnackbar(msg, { tone: 'error', durationMs: ERROR_SNACKBAR_DURATION_MS });
      }
    } finally {
      importingRef.current = false;
      if (mountedRef.current) setImporting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={() => setOpen(false)}
      title={t('opml.title')}
      testId="opml-import-dialog"
      actions={
        <>
          <Button variant="text" onClick={() => setOpen(false)}>
            {t('common.cancel')}
          </Button>
          {candidates.length > 0 ? (
            <Button
              disabled={selected.size === 0 || importing || parsing}
              data-testid="opml-confirm-import-btn"
              onClick={() => {
                void handleImport();
              }}
            >
              {t('opml.importCount', { count: selected.size })}
            </Button>
          ) : (
            <Button
              disabled={!xmlText.trim() || parsing || importing}
              data-testid="opml-parse-btn"
              onClick={() => {
                void parseOpmlText(xmlText);
              }}
            >
              {t('opml.parse')}
            </Button>
          )}
        </>
      }
    >
      {errorMsg && (
        <div className="m-error-banner" role="alert" data-testid="opml-error">
          {errorMsg}
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input
          ref={fileInputRef}
          type="file"
          accept=".opml,.xml,text/xml,application/xml"
          style={{ display: 'none' }}
          data-testid="opml-file-input"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file || parsingRef.current || importingRef.current) return;
            const session = sessionRef.current;
            void file
              .text()
              .then((text) => {
                if (!mountedRef.current || session !== sessionRef.current) return;
                setXmlText(text);
                if (!text.trim()) {
                  setCandidates([]);
                  setSelected(new Set());
                  setParsedOnce(true);
                  setErrorMsg(null);
                  return;
                }
                return parseOpmlText(text);
              })
              .catch((err) => {
                const msg = extractErrorMessage(err, t('opml.parseFailed'));
                if (mountedRef.current && session === sessionRef.current) {
                  setErrorMsg(msg);
                  showSnackbar(msg, { tone: 'error', durationMs: ERROR_SNACKBAR_DURATION_MS });
                }
              });
          }}
        />
        <Button
          variant="tonal"
          icon="folder"
          disabled={parsing || importing}
          onClick={() => fileInputRef.current?.click()}
        >
          {t('opml.chooseFile')}
        </Button>
      </div>

      {candidates.length === 0 && (
        <label className="m-field">
          <span className="m-field__label">{t('opml.pasteLabel')}</span>
          <textarea
            className="m-field__input"
            rows={5}
            data-testid="opml-xml-textarea"
            value={xmlText}
            onChange={(e) => {
              setXmlText(e.target.value);
              if (errorMsg) setErrorMsg(null);
            }}
          />
        </label>
      )}

      {parsedOnce && candidates.length === 0 && (
        <div style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>{t('opml.empty')}</div>
      )}

      {candidates.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button
              variant="text"
              disabled={importing || parsing}
              data-testid="opml-select-all-btn"
              onClick={() => {
                setSelected(new Set(candidates.map((c) => c.xmlUrl)));
                if (errorMsg) setErrorMsg(null);
              }}
            >
              {t('opml.selectAll')}
            </Button>
            <Button
              variant="text"
              disabled={importing || parsing}
              data-testid="opml-select-none-btn"
              onClick={() => {
                setSelected(new Set());
                if (errorMsg) setErrorMsg(null);
              }}
            >
              {t('opml.selectNone')}
            </Button>
          </div>
          <div
            style={{
              maxHeight: 260,
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
            data-testid="opml-candidates-list"
          >
            {candidates.map((c) => (
              <label
                key={c.xmlUrl}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '6px 8px',
                  borderRadius: 8,
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={selected.has(c.xmlUrl)}
                  disabled={importing || parsing}
                  onChange={() => toggleUrl(c.xmlUrl)}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ font: 'var(--md-sys-typescale-title-small)' }}>{c.title}</div>
                  <div
                    style={{
                      font: 'var(--md-sys-typescale-body-small)',
                      color: 'var(--md-sys-color-on-surface-variant)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {c.xmlUrl}
                  </div>
                </div>
              </label>
            ))}
          </div>
        </div>
      )}
    </Dialog>
  );
}
