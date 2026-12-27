import { useCallback, useEffect, useState } from 'react';
import { FABRIC_PRESETS, type FabricPresetName } from '@web-curtain/engine';
import {
  AlertCircle,
  Hand,
  Layers,
  MousePointerClick,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Wind,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  getActiveTabContext,
  sendMessageToTab,
  type ActiveTabContext,
} from '@/lib/tabClient';
import { loadSettings, saveSettings } from '../shared/storage';
import {
  createSettingsForPreset,
  DEFAULT_EXTENSION_SETTINGS,
  type CurtainStatus,
  type ExtensionSettings,
  type InteractionPriority,
  type RuntimeMessage,
} from '../shared/types';

interface TuningSliderProps {
  id: string;
  label: string;
  value: number;
  displayValue: string;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}

function TuningSlider({
  id,
  label,
  value,
  displayValue,
  min,
  max,
  step,
  onChange,
}: TuningSliderProps) {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <Label htmlFor={id} className="text-xs font-normal text-muted-foreground">
          {label}
        </Label>
        <span className="text-xs font-medium tabular-nums text-foreground">{displayValue}</span>
      </div>
      <Slider
        id={id}
        value={[value]}
        min={min}
        max={max}
        step={step}
        onValueChange={([next]) => {
          if (typeof next === 'number') onChange(next);
        }}
      />
    </div>
  );
}

const PRESET_LIST: FabricPresetName[] = ['silk', 'velvet', 'sheer'];

export default function App() {
  const [settings, setSettings] = useState<ExtensionSettings>(DEFAULT_EXTENSION_SETTINGS);
  const [status, setStatus] = useState<CurtainStatus>('off');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [tabContext, setTabContext] = useState<ActiveTabContext>({
    tabId: null,
    isExtensionRuntime: false,
    isScriptableUrl: true,
  });
  const [busy, setBusy] = useState(false);

  // Hydrate persisted settings and query active tab curtain status on mount.
  useEffect(() => {
    let cancelled = false;

    async function init() {
      const [loadedSettings, ctx] = await Promise.all([loadSettings(), getActiveTabContext()]);
      if (cancelled) return;

      setSettings(loadedSettings);
      setTabContext(ctx);

      if (ctx.isExtensionRuntime && ctx.tabId !== null && ctx.isScriptableUrl) {
        try {
          const state = await sendMessageToTab(ctx.tabId, { type: 'CURTAIN_GET_STATUS' });
          if (cancelled) return;
          setStatus(state.status);
          setErrorMessage(state.error ?? null);
        } catch {
          // Tab may not have content script injected yet; stay cleanly off until toggled.
        }
      }
    }

    void init();

    // Listen for status updates pushed by the content script (e.g. if user stops Chrome tab sharing).
    if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
      const listener = (message: RuntimeMessage) => {
        if (message.type === 'CURTAIN_STATUS_CHANGED') {
          setStatus(message.status);
          setErrorMessage(message.error ?? null);
        }
      };
      chrome.runtime.onMessage.addListener(listener);
      return () => {
        cancelled = true;
        chrome.runtime.onMessage.removeListener(listener);
      };
    }

    return () => {
      cancelled = true;
    };
  }, []);

  const syncSettingsToTab = useCallback(
    async (nextSettings: ExtensionSettings) => {
      await saveSettings(nextSettings);
      if (tabContext.isExtensionRuntime && tabContext.tabId !== null && status === 'active') {
        try {
          await sendMessageToTab(tabContext.tabId, {
            type: 'CURTAIN_UPDATE_SETTINGS',
            settings: nextSettings,
          });
        } catch {
          // Ignore transient messaging errors if the tab navigated.
        }
      }
    },
    [status, tabContext],
  );

  const patchSettings = useCallback(
    (partial: Partial<ExtensionSettings>) => {
      setSettings((prev) => {
        const next = { ...prev, ...partial };
        void syncSettingsToTab(next);
        return next;
      });
    },
    [syncSettingsToTab],
  );

  const handlePresetChange = useCallback(
    (presetName: string) => {
      if (presetName !== 'silk' && presetName !== 'velvet' && presetName !== 'sheer') return;
      setSettings((prev) => {
        const next = createSettingsForPreset(presetName, prev);
        void syncSettingsToTab(next);
        return next;
      });
    },
    [syncSettingsToTab],
  );

  const handleResetDefaults = useCallback(() => {
    const next = createSettingsForPreset(settings.preset, {
      interactionPriority: 'curtain',
      enableHoverWake: true,
      enableScrollRipple: true,
      pokeStrength: 3.4,
    });
    setSettings(next);
    void syncSettingsToTab(next);
  }, [settings.preset, syncSettingsToTab]);

  const handleMasterToggle = async (checked: boolean) => {
    if (!tabContext.isExtensionRuntime) {
      // Interactive state toggle when previewing Popup standalone in Vite dev server.
      setStatus(checked ? 'active' : 'off');
      setErrorMessage(null);
      return;
    }

    if (tabContext.tabId === null || !tabContext.isScriptableUrl) {
      setErrorMessage('Web Curtain only runs on standard http:// and https:// webpages.');
      return;
    }

    setBusy(true);
    setErrorMessage(null);
    try {
      const response = await sendMessageToTab(
        tabContext.tabId,
        checked
          ? { type: 'CURTAIN_ENABLE', settings }
          : { type: 'CURTAIN_DISABLE' },
      );
      setStatus(response.status);
      setErrorMessage(response.error ?? null);
    } catch (err) {
      setStatus('error');
      setErrorMessage(err instanceof Error ? err.message : 'Unable to reach the active webpage.');
    } finally {
      setBusy(false);
    }
  };

  const handleTriggerGust = async () => {
    if (!tabContext.isExtensionRuntime || tabContext.tabId === null) return;
    try {
      await sendMessageToTab(tabContext.tabId, { type: 'CURTAIN_TRIGGER_GUST', strength: 3.8 });
    } catch {
      // Ignore if curtain is inactive.
    }
  };

  const handleResetCloth = async () => {
    if (!tabContext.isExtensionRuntime || tabContext.tabId === null) return;
    try {
      await sendMessageToTab(tabContext.tabId, { type: 'CURTAIN_RESET_CLOTH' });
    } catch {
      // Ignore if curtain is inactive.
    }
  };

  const isEnabled = status === 'active' || status === 'authorizing';
  const toggleDisabled = busy || (tabContext.isExtensionRuntime && !tabContext.isScriptableUrl);
  const currentPreset = FABRIC_PRESETS[settings.preset];

  const renderStatusBadge = () => {
    if (status === 'active') {
      return (
        <Badge variant="active">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
          Active
        </Badge>
      );
    }
    if (status === 'authorizing') {
      return (
        <Badge variant="secondary">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-zinc-500" />
          Authorizing
        </Badge>
      );
    }
    if (status === 'error') {
      return <Badge variant="destructive">Error</Badge>;
    }
    return <Badge variant="outline">Off</Badge>;
  };

  return (
    <div className="w-[360px] bg-background text-foreground p-4 space-y-3.5 select-none">
      {/* Header + Master Toggle */}
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-2xs">
            <Layers className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-semibold tracking-tight text-foreground">Web Curtain</h1>
              {renderStatusBadge()}
            </div>
            <p className="text-[11px] text-muted-foreground truncate">
              {tabContext.isExtensionRuntime
                ? 'Live Element Capture • Daily Flat'
                : 'Popup Preview Mode • Daily Flat'}
            </p>
          </div>
        </div>

        <Switch
          aria-label="Toggle Web Curtain"
          checked={isEnabled}
          disabled={toggleDisabled}
          onCheckedChange={(checked) => void handleMasterToggle(checked)}
        />
      </header>

      {/* Restricted page or capture error notice */}
      {(errorMessage || (tabContext.isExtensionRuntime && !tabContext.isScriptableUrl)) && (
        <div className="flex items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <p className="leading-relaxed">
            {errorMessage ?? 'Open an http:// or https:// webpage to enable Web Curtain.'}
          </p>
        </div>
      )}

      {/* Quick Actions */}
      <div className="grid grid-cols-2 gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={status !== 'active' && tabContext.isExtensionRuntime}
          onClick={() => void handleTriggerGust()}
        >
          <Wind />
          Wind Gust
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={status !== 'active' && tabContext.isExtensionRuntime}
          onClick={() => void handleResetCloth()}
        >
          <RotateCcw />
          Settle Cloth
        </Button>
      </div>

      {/* Fabric Preset Selector */}
      <section className="space-y-1.5">
        <div className="flex items-center justify-between">
          <Label className="text-[11px] uppercase tracking-wider text-muted-foreground">
            Fabric Preset
          </Label>
          <button
            type="button"
            onClick={handleResetDefaults}
            className="text-[11px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
          >
            Reset defaults
          </button>
        </div>
        <Tabs value={settings.preset} onValueChange={handlePresetChange}>
          <TabsList>
            {PRESET_LIST.map((presetKey) => (
              <TabsTrigger key={presetKey} value={presetKey}>
                {FABRIC_PRESETS[presetKey].label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <p className="text-[11px] leading-snug text-muted-foreground">
          {currentPreset.description}
        </p>
      </section>

      {/* Fine-Tuning Card */}
      <Card>
        <CardContent className="p-3">
          <Tabs defaultValue="physics">
            <TabsList>
              <TabsTrigger value="physics" className="gap-1">
                <SlidersHorizontal className="h-3 w-3" />
                Physics
              </TabsTrigger>
              <TabsTrigger value="material" className="gap-1">
                <Sparkles className="h-3 w-3" />
                Material
              </TabsTrigger>
              <TabsTrigger value="interaction" className="gap-1">
                <Hand className="h-3 w-3" />
                Input
              </TabsTrigger>
            </TabsList>

            <TabsContent value="physics" className="space-y-3.5">
              <TuningSlider
                id="slider-wind"
                label="Wind Strength"
                value={settings.windStrength}
                displayValue={settings.windStrength.toFixed(2)}
                min={0}
                max={4}
                step={0.05}
                onChange={(windStrength) => patchSettings({ windStrength })}
              />
              <TuningSlider
                id="slider-gravity"
                label="Gravity"
                value={settings.gravity}
                displayValue={settings.gravity.toFixed(1)}
                min={0}
                max={15}
                step={0.2}
                onChange={(gravity) => patchSettings({ gravity })}
              />
              <TuningSlider
                id="slider-restore"
                label="Flat Restore"
                value={settings.dailyRestoreStiffness}
                displayValue={settings.dailyRestoreStiffness.toFixed(0)}
                min={2}
                max={40}
                step={1}
                onChange={(dailyRestoreStiffness) => patchSettings({ dailyRestoreStiffness })}
              />
              <TuningSlider
                id="slider-poke"
                label="Poke Impulse"
                value={settings.pokeStrength}
                displayValue={settings.pokeStrength.toFixed(1)}
                min={0.5}
                max={8}
                step={0.1}
                onChange={(pokeStrength) => patchSettings({ pokeStrength })}
              />
            </TabsContent>

            <TabsContent value="material" className="space-y-3.5">
              <TuningSlider
                id="slider-shading"
                label="Fold Shading"
                value={settings.shadingStrength}
                displayValue={`${Math.round(settings.shadingStrength * 100)}%`}
                min={0}
                max={1}
                step={0.02}
                onChange={(shadingStrength) => patchSettings({ shadingStrength })}
              />
              <TuningSlider
                id="slider-ao"
                label="Fold Depth (AO)"
                value={settings.foldAoStrength}
                displayValue={`${Math.round(settings.foldAoStrength * 100)}%`}
                min={0}
                max={1}
                step={0.02}
                onChange={(foldAoStrength) => patchSettings({ foldAoStrength })}
              />
              <TuningSlider
                id="slider-sheen"
                label="Fabric Sheen"
                value={settings.sheenStrength}
                displayValue={`${Math.round(settings.sheenStrength * 100)}%`}
                min={0}
                max={0.8}
                step={0.02}
                onChange={(sheenStrength) => patchSettings({ sheenStrength })}
              />
              <TuningSlider
                id="slider-opacity"
                label="Opacity"
                value={settings.opacity}
                displayValue={`${Math.round(settings.opacity * 100)}%`}
                min={0.3}
                max={1}
                step={0.02}
                onChange={(opacity) => patchSettings({ opacity })}
              />
            </TabsContent>

            <TabsContent value="interaction" className="space-y-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-normal text-muted-foreground">
                  Pointer Priority
                </Label>
                <div className="grid grid-cols-2 gap-1.5 mt-1">
                  {(
                    [
                      { key: 'curtain', label: 'Curtain First', icon: Hand },
                      { key: 'page', label: 'Page Direct', icon: MousePointerClick },
                    ] as const
                  ).map(({ key, label, icon: Icon }) => {
                    const active = settings.interactionPriority === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() =>
                          patchSettings({ interactionPriority: key as InteractionPriority })
                        }
                        className={`flex items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                          active
                            ? 'border-primary bg-primary text-primary-foreground shadow-2xs'
                            : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                        {label}
                      </button>
                    );
                  })}
                </div>
                <p className="text-[11px] leading-snug text-muted-foreground">
                  {settings.interactionPriority === 'curtain'
                    ? 'Drag pulls cloth folds; quick clicks poke & click links underneath.'
                    : 'Clicks and text selection pass straight through to the webpage.'}
                </p>
              </div>

              <Separator />

              <div className="flex items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <Label htmlFor="switch-hover-wake">Hover Air Wake</Label>
                  <p className="text-[11px] text-muted-foreground">
                    Fast cursor movement ripples nearby fabric
                  </p>
                </div>
                <Switch
                  id="switch-hover-wake"
                  checked={settings.enableHoverWake}
                  onCheckedChange={(enableHoverWake) => patchSettings({ enableHoverWake })}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <Label htmlFor="switch-scroll-ripple">Scroll Inertia Wave</Label>
                  <p className="text-[11px] text-muted-foreground">
                    Mouse wheel scrolling nudges vertical ripples
                  </p>
                </div>
                <Switch
                  id="switch-scroll-ripple"
                  checked={settings.enableScrollRipple}
                  onCheckedChange={(enableScrollRipple) => patchSettings({ enableScrollRipple })}
                />
              </div>
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      {/* Footer Hint */}
      <footer className="flex items-center justify-between text-[11px] text-muted-foreground pt-0.5">
        <span>Hold Alt to temporarily pass clicks through</span>
        <span className="font-mono text-[10px]">MV3</span>
      </footer>
    </div>
  );
}
