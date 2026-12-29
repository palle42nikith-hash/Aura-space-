import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Eraser,
  Lock,
  Move,
  RotateCw,
  ShoppingBag,
  Sparkles,
  Trash2,
  Type,
  Unlock,
  Upload,
} from 'lucide-react';
import { PRICING_CONFIG, formatINR } from '../config/pricing';
import { AI_PROMPT_PRESETS, PRODUCTS } from '../data/catalog';
import { renderArtworkDataUrl } from '../lib/artworkRenderer';
import { buildColorizedTeeBlank } from '../lib/customizerUtils';
import { buildFeatheredPrintFromPhoto } from '../lib/garment3d';
import {
  CustomDesignPayload,
  EquippedClosetDesign,
  GARMENT_COLOR_HEX,
  GarmentColor,
  GarmentFit,
  PrintZone,
  ShirtSize,
} from '../types';
import { flattenLowResMockup } from './ProtectedMockup';

interface DesignLabPageProps {
  initialDesign?: EquippedClosetDesign | null;
  onAddCustomToBag: (payload: CustomDesignPayload, unitPrice: number, size: ShirtSize) => void;
  onEquipInCloset: (design: EquippedClosetDesign) => void;
}

interface CanvasLayer {
  id: string;
  type: 'image' | 'text';
  x: number; // relative to safe zone center (-1..1 normalized)
  y: number;
  width: number; // px in 460x540 studio stage
  height: number;
  rotation: number; // degrees
  src?: string;
  text?: string;
  textColor?: string;
  fontSize?: number;
  locked?: boolean;
}

const STAGE_W = 460;
const STAGE_H = 540;
const PX_PER_INCH = 18;

const ZONE_BOUNDS: Record<PrintZone, { x: number; y: number; w: number; h: number; placement: 'front' | 'back' }> = {
  'left-chest': { x: 244, y: 150, w: 86, h: 86, placement: 'front' },
  'front-center': { x: 132, y: 138, w: 196, h: 248, placement: 'front' },
  'oversized-back': { x: 118, y: 122, w: 224, h: 288, placement: 'back' },
  sleeve: { x: 344, y: 170, w: 66, h: 150, placement: 'front' },
};

const FIT_OPTIONS: Array<{ id: GarmentFit; label: string; gsm: 200 | 240 | 260; price: number }> = [
  { id: 'regular200', label: 'Regular Fit', gsm: 200, price: PRICING_CONFIG.customBase.regular200 },
  { id: 'oversized240', label: 'Oversized Boxy', gsm: 240, price: PRICING_CONFIG.customBase.oversized240 },
  { id: 'heavyweight260', label: 'Heavyweight Drop', gsm: 260, price: PRICING_CONFIG.customBase.heavyweight260 },
];

const SIZES: ShirtSize[] = ['S', 'M', 'L', 'XL', 'XXL'];

const STAMP_PRODUCTS = [
  PRODUCTS.find((p) => p.id === 'ee-myt-01')!,
  PRODUCTS.find((p) => p.id === 'ii-car-01')!,
  PRODUCTS.find((p) => p.id === 'ii-ani-01')!,
  PRODUCTS.find((p) => p.id === 'ee-myt-04')!,
  PRODUCTS.find((p) => p.id === 'ee-myt-07')!,
  PRODUCTS.find((p) => p.id === 'ii-car-07')!,
];

function getOrCreateSessionId(): string {
  try {
    let id = localStorage.getItem('aura_session_id');
    if (!id) {
      id = `as_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem('aura_session_id', id);
    }
    return id;
  } catch {
    return 'guest_session';
  }
}

export function DesignLabPage({
  initialDesign,
  onAddCustomToBag,
  onEquipInCloset,
}: DesignLabPageProps) {
  const stageRef = useRef<HTMLCanvasElement | null>(null);
  const loadedImagesRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const sessionId = useMemo(() => getOrCreateSessionId(), []);

  const [fit, setFit] = useState<GarmentFit>('oversized240');
  const [color, setColor] = useState<GarmentColor>(initialDesign?.color || 'obsidian');
  const [zone, setZone] = useState<PrintZone>(
    initialDesign?.placement === 'back' ? 'oversized-back' : 'front-center'
  );
  const [size, setSize] = useState<ShirtSize>('L');
  const [designTitle, setDesignTitle] = useState(
    initialDesign ? `${initialDesign.name} Custom` : 'Custom Obsidian Edition'
  );

  const [blankTeeUrl, setBlankTeeUrl] = useState<string>('');
  const [layers, setLayers] = useState<CanvasLayer[]>(() => {
    const starterSrc = initialDesign?.customDataUrl || '';
    return starterSrc
      ? [
          {
            id: 'layer-init',
            type: 'image',
            x: 0,
            y: 0,
            width: 176,
            height: 210,
            rotation: 0,
            src: starterSrc,
            locked: true,
          },
        ]
      : [];
  });
  const [selectedLayerId, setSelectedLayerId] = useState<string | null>(() =>
    initialDesign?.customDataUrl ? 'layer-init' : null
  );

  // Text stamp state
  const [textInput, setTextInput] = useState('AURA ARCHIVE');
  const [textColor, setTextColor] = useState('#D4A359');

  // AI Generator state
  const [prompt, setPrompt] = useState('');
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState('');
  const [genNotice, setGenNotice] = useState('');
  const [creditsRemaining, setCreditsRemaining] = useState<number>(PRICING_CONFIG.aiDailyFreeCredits);
  const [watermarkedPreview, setWatermarkedPreview] = useState(false);
  const [rightsConfirmed, setRightsConfirmed] = useState(false);

  // Drag / Resize / Rotate interaction state
  const dragModeRef = useRef<{
    mode: 'move' | 'resize' | 'rotate';
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    origW: number;
    origH: number;
    origRot: number;
  } | null>(null);

  // Load photorealistic re-tinted blank heavyweight cotton tee photo for active colorway & side
  const activeSide = ZONE_BOUNDS[zone].placement;
  useEffect(() => {
    let cancelled = false;
    const isDarkBase = color !== 'bone';
    const swatchHex = GARMENT_COLOR_HEX[color].clothHex;
    buildColorizedTeeBlank(activeSide, color === 'obsidian' ? '#111113' : swatchHex, isDarkBase).then(
      (url) => {
        if (!cancelled) setBlankTeeUrl(url);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [color, activeSide]);

  // Upgrade starter graphic to real extracted studio artwork from heroImage
  useEffect(() => {
    if (initialDesign?.customDataUrl) return;
    let cancelled = false;
    const starter = PRODUCTS.find((p) => p.id === (initialDesign?.productId || 'ee-myt-01')) || PRODUCTS[0];
    const loadStarter = starter.heroImage
      ? buildFeatheredPrintFromPhoto(
          starter.heroImage,
          starter.printPlacement,
          Boolean(starter.isIsolatedGraphic)
        )
      : Promise.resolve(
          renderArtworkDataUrl(starter.motif, starter.accentHex, starter.secondaryHex, starter.name, 640)
        );
    loadStarter.then((src) => {
      if (cancelled) return;
      setLayers((prev) =>
        prev.length > 0
          ? prev
          : [
              {
                id: 'layer-init',
                type: 'image',
                x: 0,
                y: 0,
                width: 184,
                height: 214,
                rotation: 0,
                src,
                locked: true,
              },
            ]
      );
      setSelectedLayerId((prev) => prev ?? 'layer-init');
    });
    return () => {
      cancelled = true;
    };
  }, [initialDesign]);

  // Load daily AI credit balance from server
  useEffect(() => {
    fetch('/api/design-lab/credits', { headers: { 'x-session-id': sessionId } })
      .then((r) => r.json())
      .then((d) => {
        if (typeof d?.remaining === 'number') setCreditsRemaining(d.remaining);
      })
      .catch(() => {});
  }, [sessionId]);

  const activeLayer = layers.find((l) => l.id === selectedLayerId) || null;
  const activeBounds = ZONE_BOUNDS[zone];
  const fitMeta = FIT_OPTIONS.find((f) => f.id === fit)!;
  const zoneMeta = PRICING_CONFIG.printZones[zone];

  // Dynamic live dimensions in inches
  const widthIn = activeLayer ? Number((activeLayer.width / PX_PER_INCH).toFixed(1)) : 0;
  const heightIn = activeLayer ? Number((activeLayer.height / PX_PER_INCH).toFixed(1)) : 0;
  const areaSqIn = widthIn * heightIn;

  // Dynamic pricing wired directly to src/config/pricing.ts
  const largeAreaExtra =
    areaSqIn > PRICING_CONFIG.largeAreaThresholdSqIn ? PRICING_CONFIG.largeAreaSurcharge : 0;
  const liveTotalPrice = fitMeta.price + zoneMeta.surcharge + largeAreaExtra;

  // Ensure all image sources are loaded before drawing
  const ensureImage = useCallback((src: string, onLoad: () => void): HTMLImageElement | null => {
    const cached = loadedImagesRef.current.get(src);
    if (cached && cached.complete && cached.naturalWidth > 0) return cached;
    if (!cached) {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = onLoad;
      img.src = src;
      loadedImagesRef.current.set(src, img);
    }
    return null;
  }, []);

  // Main Canvas redraw routine
  const drawStage = useCallback(() => {
    const canvas = stageRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const isLight = color === 'bone';

    ctx.clearRect(0, 0, STAGE_W, STAGE_H);

    // Subtle luxury studio backdrop behind real blank tee photo
    ctx.fillStyle = '#0A0A0A';
    ctx.fillRect(0, 0, STAGE_W, STAGE_H);
    const bgGrad = ctx.createRadialGradient(STAGE_W / 2, 230, 50, STAGE_W / 2, 270, 340);
    bgGrad.addColorStop(0, 'rgba(212, 163, 89, 0.06)');
    bgGrad.addColorStop(1, 'rgba(10, 10, 10, 0)');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, STAGE_W, STAGE_H);

    // Draw real photorealistic heavyweight cotton blank tee photo (no flat polygons)
    if (blankTeeUrl) {
      const teeImg = ensureImage(blankTeeUrl, drawStage);
      if (teeImg) {
        const iw = Math.max(1, teeImg.naturalWidth || teeImg.width);
        const ih = Math.max(1, teeImg.naturalHeight || teeImg.height);
        const scale = Math.min(STAGE_W / iw, STAGE_H / ih);
        const dw = iw * scale;
        const dh = ih * scale;
        ctx.drawImage(teeImg, (STAGE_W - dw) / 2, (STAGE_H - dh) / 2, dw, dh);
      }
    }

    // Dashed Safe Print Boundary Lock
    const b = activeBounds;
    ctx.save();
    ctx.strokeStyle = 'rgba(212, 163, 89, 0.72)';
    ctx.setLineDash([6, 5]);
    ctx.lineWidth = 1.4;
    ctx.strokeRect(b.x, b.y, b.w, b.h);
    ctx.setLineDash([]);
    ctx.fillStyle = '#D4A359';
    ctx.font = '500 10px "JetBrains Mono", monospace';
    ctx.fillText(zoneMeta.label.toUpperCase(), b.x, b.y - 7);
    ctx.restore();

    // Clip layers inside safe zone
    ctx.save();
    ctx.beginPath();
    ctx.rect(b.x, b.y, b.w, b.h);
    ctx.clip();

    layers.forEach((layer) => {
      const cx = b.x + b.w / 2 + layer.x * (b.w / 2);
      const cy = b.y + b.h / 2 + layer.y * (b.h / 2);

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate((layer.rotation * Math.PI) / 180);

      if (layer.type === 'image' && layer.src) {
        const img = ensureImage(layer.src, drawStage);
        if (img) {
          // Realistic fabric ink blending: multiply on bone/light tees, screen on dark tees
          ctx.globalCompositeOperation = isLight ? 'multiply' : 'screen';
          ctx.globalAlpha = isLight ? 0.94 : 0.96;
          ctx.drawImage(img, -layer.width / 2, -layer.height / 2, layer.width, layer.height);
          ctx.globalCompositeOperation = 'source-over';
          ctx.globalAlpha = 1;
        }
      } else if (layer.type === 'text' && layer.text) {
        ctx.fillStyle = layer.textColor || '#F4F1EA';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = `700 ${layer.fontSize || 24}px "Archivo", sans-serif`;
        ctx.fillText(layer.text, 0, 0);
      }

      if (watermarkedPreview && layer.type === 'image') {
        ctx.fillStyle = 'rgba(244,241,234,0.22)';
        ctx.font = '600 11px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        ctx.fillText('AURA PREVIEW · UNLOCK AT CHECKOUT', 0, 0);
      }

      ctx.restore();
    });

    ctx.restore();

    // Selection bounding box & resize/rotate handles
    if (activeLayer) {
      const cx = b.x + b.w / 2 + activeLayer.x * (b.w / 2);
      const cy = b.y + b.h / 2 + activeLayer.y * (b.h / 2);
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate((activeLayer.rotation * Math.PI) / 180);

      ctx.strokeStyle = activeLayer.locked ? '#D4A359' : '#06B6D4';
      ctx.lineWidth = 1.5;
      if (activeLayer.locked) ctx.setLineDash([5, 4]);
      ctx.strokeRect(
        -activeLayer.width / 2,
        -activeLayer.height / 2,
        activeLayer.width,
        activeLayer.height
      );
      if (activeLayer.locked) ctx.setLineDash([]);

      if (!activeLayer.locked) {
        // Resize handle (bottom-right)
        ctx.fillStyle = '#06B6D4';
        ctx.fillRect(activeLayer.width / 2 - 6, activeLayer.height / 2 - 6, 12, 12);

        // Rotate handle (top-center)
        ctx.beginPath();
        ctx.moveTo(0, -activeLayer.height / 2);
        ctx.lineTo(0, -activeLayer.height / 2 - 20);
        ctx.stroke();
        ctx.fillStyle = '#D4A359';
        ctx.beginPath();
        ctx.arc(0, -activeLayer.height / 2 - 20, 6, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }, [activeBounds, activeLayer, blankTeeUrl, color, ensureImage, layers, watermarkedPreview, zoneMeta.label]);

  useEffect(() => {
    drawStage();
  }, [drawStage]);

  // Pointer handlers for drag, resize, rotate
  const getCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = stageRef.current!.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * STAGE_W,
      y: ((e.clientY - rect.top) / rect.height) * STAGE_H,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!activeLayer || activeLayer.locked) return;
    const pt = getCanvasPoint(e);
    const b = activeBounds;
    const cx = b.x + b.w / 2 + activeLayer.x * (b.w / 2);
    const cy = b.y + b.h / 2 + activeLayer.y * (b.h / 2);

    // Check rotate handle distance
    const rad = (activeLayer.rotation * Math.PI) / 180;
    const rotX = cx + Math.sin(rad) * (activeLayer.height / 2 + 20);
    const rotY = cy - Math.cos(rad) * (activeLayer.height / 2 + 20);
    if (Math.hypot(pt.x - rotX, pt.y - rotY) < 16) {
      dragModeRef.current = {
        mode: 'rotate',
        startX: pt.x,
        startY: pt.y,
        origX: activeLayer.x,
        origY: activeLayer.y,
        origW: activeLayer.width,
        origH: activeLayer.height,
        origRot: activeLayer.rotation,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    // Check resize handle distance
    const resX = cx + (activeLayer.width / 2) * Math.cos(rad) - (activeLayer.height / 2) * Math.sin(rad);
    const resY = cy + (activeLayer.width / 2) * Math.sin(rad) + (activeLayer.height / 2) * Math.cos(rad);
    if (Math.hypot(pt.x - resX, pt.y - resY) < 18) {
      dragModeRef.current = {
        mode: 'resize',
        startX: pt.x,
        startY: pt.y,
        origX: activeLayer.x,
        origY: activeLayer.y,
        origW: activeLayer.width,
        origH: activeLayer.height,
        origRot: activeLayer.rotation,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    // Move inside layer bounds
    if (
      Math.abs(pt.x - cx) < activeLayer.width * 0.6 &&
      Math.abs(pt.y - cy) < activeLayer.height * 0.6
    ) {
      dragModeRef.current = {
        mode: 'move',
        startX: pt.x,
        startY: pt.y,
        origX: activeLayer.x,
        origY: activeLayer.y,
        origW: activeLayer.width,
        origH: activeLayer.height,
        origRot: activeLayer.rotation,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragModeRef.current;
    if (!drag || !activeLayer) return;
    const pt = getCanvasPoint(e);
    const b = activeBounds;

    setLayers((prev) =>
      prev.map((l) => {
        if (l.id !== activeLayer.id) return l;
        if (drag.mode === 'move') {
          const dx = (pt.x - drag.startX) / (b.w / 2);
          const dy = (pt.y - drag.startY) / (b.h / 2);
          return {
            ...l,
            x: Math.max(-0.9, Math.min(0.9, drag.origX + dx)),
            y: Math.max(-0.9, Math.min(0.9, drag.origY + dy)),
          };
        }
        if (drag.mode === 'resize') {
          const dx = pt.x - drag.startX;
          const dy = pt.y - drag.startY;
          const delta = Math.max(dx, dy);
          const ratio = drag.origH / Math.max(1, drag.origW);
          const nextW = Math.max(48, Math.min(b.w * 1.15, drag.origW + delta * 1.4));
          return { ...l, width: nextW, height: nextW * ratio };
        }
        // Rotate
        const cx = b.x + b.w / 2 + l.x * (b.w / 2);
        const cy = b.y + b.h / 2 + l.y * (b.h / 2);
        const angle = (Math.atan2(pt.y - cy, pt.x - cx) * 180) / Math.PI + 90;
        return { ...l, rotation: Math.round(angle) };
      })
    );
  };

  const handlePointerUp = () => {
    dragModeRef.current = null;
  };

  // Upload local PNG/SVG artwork
  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const src = String(reader.result);
      const id = `upload_${Date.now()}`;
      setLayers((prev) => [
        ...prev,
        { id, type: 'image', x: 0, y: 0, width: 165, height: 165, rotation: 0, src, locked: true },
      ]);
      setSelectedLayerId(id);
      setWatermarkedPreview(false);
    };
    reader.readAsDataURL(file);
  };

  // Add curated real studio graphic stamp extracted from heroImage
  const addStamp = (product: typeof PRODUCTS[number]) => {
    const load = product.heroImage
      ? buildFeatheredPrintFromPhoto(
          product.heroImage,
          product.printPlacement,
          Boolean(product.isIsolatedGraphic)
        )
      : Promise.resolve(
          renderArtworkDataUrl(
            product.motif,
            product.accentHex,
            product.secondaryHex,
            product.name,
            640
          )
        );

    load.then((src) => {
      const id = `stamp_${Date.now()}`;
      setLayers((prev) => [
        ...prev,
        { id, type: 'image', x: 0, y: 0, width: 184, height: 214, rotation: 0, src, locked: true },
      ]);
      setSelectedLayerId(id);
      setWatermarkedPreview(false);
      setDesignTitle(`${product.name.split(' — ')[0]} Custom`);
    });
  };

  // Add custom typography text layer
  const addTextLayer = () => {
    const clean = textInput.trim();
    if (!clean) return;
    const id = `text_${Date.now()}`;
    setLayers((prev) => [
      ...prev,
      {
        id,
        type: 'text',
        x: 0,
        y: 0.45,
        width: Math.min(200, clean.length * 14 + 24),
        height: 36,
        rotation: 0,
        text: clean.toUpperCase().slice(0, 24),
        textColor,
        fontSize: 20,
      },
    ]);
    setSelectedLayerId(id);
  };

  // One-click dark background removal (chroma-key #0A0A0A -> alpha 0)
  const removeDarkBackground = () => {
    if (!activeLayer || activeLayer.type !== 'image' || !activeLayer.src) return;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth || 512;
      c.height = img.naturalHeight || 512;
      const ctx = c.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, c.width, c.height);
      const d = data.data;
      for (let i = 0; i < d.length; i += 4) {
        const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        if (lum < 26) {
          d[i + 3] = 0;
        } else if (lum < 48) {
          d[i + 3] = Math.round(((lum - 26) / 22) * d[i + 3]);
        }
      }
      ctx.putImageData(data, 0, 0);
      const cleaned = c.toDataURL('image/png');
      setLayers((prev) =>
        prev.map((l) => (l.id === activeLayer.id ? { ...l, src: cleaned } : l))
      );
      setGenNotice('Background knocked out to transparent DTF-ready alpha.');
    };
    img.src = activeLayer.src;
  };

  // Call Server-Side Gemini AI Image Generator
  const handleGenerateAi = async () => {
    if (prompt.trim().length < 4) {
      setGenError('Describe the streetwear graphic you want to create.');
      return;
    }
    setGenError('');
    setGenNotice('');
    setGenerating(true);
    try {
      const res = await fetch('/api/design-lab/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-session-id': sessionId },
        body: JSON.stringify({ prompt, sessionId }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (typeof data?.credits?.remaining === 'number') {
          setCreditsRemaining(data.credits.remaining);
        }
        throw new Error(data.error || 'Generation failed.');
      }

      if (typeof data?.credits?.remaining === 'number') {
        setCreditsRemaining(data.credits.remaining);
      }
      const id = `ai_${Date.now()}`;
      setLayers([
        {
          id,
          type: 'image',
          x: 0,
          y: 0,
          width: 185,
          height: 185,
          rotation: 0,
          src: data.imageDataUrl,
          locked: true,
        },
      ]);
      setSelectedLayerId(id);
      setWatermarkedPreview(true);
      setGenNotice(
        data.copyrightFilterApplied
          ? 'Generated with trademark-safe prompt filter & cinema-grade DTF enhancement.'
          : 'Generated with cinema-grade chiaroscuro DTF enhancement.'
      );
    } catch (err: unknown) {
      setGenError(err instanceof Error ? err.message : 'Unexpected generation error.');
    } finally {
      setGenerating(false);
    }
  };

  // Export clean transparent print_ready_file.png from active layers
  const exportPrintReadyDataUrl = (): string => {
    const out = document.createElement('canvas');
    out.width = 900;
    out.height = 1040;
    const ctx = out.getContext('2d');
    if (!ctx) return '';
    ctx.clearRect(0, 0, out.width, out.height);

    layers.forEach((layer) => {
      const cx = out.width / 2 + layer.x * (out.width * 0.36);
      const cy = out.height / 2 + layer.y * (out.height * 0.36);
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate((layer.rotation * Math.PI) / 180);
      const scale = 3.2;
      if (layer.type === 'image' && layer.src) {
        const img = loadedImagesRef.current.get(layer.src);
        if (img && img.complete && img.naturalWidth > 0) {
          ctx.drawImage(
            img,
            -(layer.width * scale) / 2,
            -(layer.height * scale) / 2,
            layer.width * scale,
            layer.height * scale
          );
        }
      } else if (layer.type === 'text' && layer.text) {
        ctx.fillStyle = layer.textColor || '#F4F1EA';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = `700 ${(layer.fontSize || 20) * scale}px "Archivo", sans-serif`;
        ctx.fillText(layer.text, 0, 0);
      }
      ctx.restore();
    });

    return out.toDataURL('image/png');
  };

  const handleEquipCloset = () => {
    const printReadyDataUrl = exportPrintReadyDataUrl();
    const artUrl = printReadyDataUrl || layers.find((l) => l.src)?.src;
    onEquipInCloset({
      id: `custom_${Date.now()}`,
      name: designTitle.trim() || 'Custom Studio Edition',
      gsm: fitMeta.gsm,
      color,
      placement: activeBounds.placement,
      price: liveTotalPrice,
      frontArtworkUrl: activeBounds.placement === 'front' ? artUrl : undefined,
      backArtworkUrl: activeBounds.placement === 'back' ? artUrl : undefined,
      customDataUrl: artUrl,
      isCustom: true,
    });
  };

  const handleAddCommission = async () => {
    if (!rightsConfirmed) {
      setGenError('Please confirm ownership rights before adding a custom commission.');
      return;
    }
    setGenError('');
    const rawPreview = stageRef.current?.toDataURL('image/png') || '';
    const mockupPreviewDataUrl = await flattenLowResMockup(
      rawPreview,
      420,
      'AURA SPACE · PREVIEW'
    );
    const printReadyDataUrl = exportPrintReadyDataUrl();

    onAddCustomToBag(
      {
        id: `custom_${Date.now()}`,
        name: designTitle.trim() || 'Custom Studio Edition',
        garmentType: 'tee',
        fit,
        gsm: fitMeta.gsm,
        color,
        zone,
        widthIn,
        heightIn,
        mockupPreviewDataUrl,
        printReadyDataUrl,
        sourcePrompt: prompt || undefined,
        rightsConfirmed: true,
      },
      liveTotalPrice,
      size
    );
  };

  return (
    <div className="cosmic-canvas min-h-screen">
      <div className="mx-auto max-w-[1440px] px-5 py-10 sm:px-8 lg:px-10">
        {/* Studio Header */}
        <div className="flex flex-col justify-between gap-4 border-b border-white/10 pb-6 md:flex-row md:items-end">
          <div>
            <p className="font-mono text-xs tracking-[0.18em] text-[#06B6D4] uppercase">
              Custom AI Print Studio · Design Lab
            </p>
            <h1 className="mt-2 font-display text-3xl font-bold text-[#F4F1EA]">
              Build a One-Off Commission
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-4 text-xs">
            <div className="rounded-md border border-white/12 bg-[#121214] px-3.5 py-2 font-mono text-[#D4A359] tabular-nums">
              AI Credits Today: {creditsRemaining} / {PRICING_CONFIG.aiDailyFreeCredits}
            </div>
            <button
              onClick={handleEquipCloset}
              className="rounded-md border border-[#D4A359] bg-[#D4A359]/10 px-4 py-2 text-xs font-semibold text-[#D4A359] hover:bg-[#D4A359] hover:text-[#0A0A0A] transition-colors cursor-pointer"
            >
              Equip in 3D Closet
            </button>
          </div>
        </div>

        {/* Main 3-Column Studio Workspace */}
        <div className="mt-8 grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Left Panel: AI Generator & Assets */}
          <div className="space-y-5 lg:col-span-4">
            {/* AI Prompt Engine */}
            <div className="rounded-xl border border-white/10 bg-[#121214] p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="flex items-center gap-2 font-display text-sm font-semibold text-[#F4F1EA]">
                  <Sparkles className="h-4 w-4 text-[#06B6D4]" />
                  AI Graphic Engine
                </h2>
                <span className="font-mono text-[10px] text-[#9CA3AF]">DTF 300 DPI</span>
              </div>

              <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                rows={3}
                placeholder="e.g. Unbadged midnight coupe rear taillights with volumetric smoke..."
                className="w-full rounded-md border border-white/12 bg-[#0A0A0A] p-3 text-xs text-[#F4F1EA] placeholder:text-[#71717A] focus:border-[#06B6D4] focus:outline-none"
              />

              <button
                onClick={handleGenerateAi}
                disabled={generating}
                className="w-full rounded-md bg-[#06B6D4] py-2.5 text-xs font-semibold text-[#0A0A0A] hover:bg-[#22D3EE] transition-colors disabled:opacity-50 cursor-pointer"
              >
                {generating ? 'Enhancing & Generating...' : 'Generate Artwork (1 Credit)'}
              </button>

              {genError && (
                <p className="rounded-md border border-red-500/30 bg-red-500/10 p-2.5 text-[11px] text-red-300">
                  {genError}
                </p>
              )}
              {genNotice && (
                <p className="rounded-md border border-[#D4A359]/30 bg-[#D4A359]/10 p-2.5 text-[11px] text-[#D4A359]">
                  {genNotice}
                </p>
              )}

              {/* One-Click Presets */}
              <div>
                <p className="mb-2 text-[11px] text-[#9CA3AF]">One-click style presets:</p>
                <div className="flex flex-wrap gap-1.5">
                  {AI_PROMPT_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      onClick={() => setPrompt(preset.prompt)}
                      className="rounded border border-white/12 bg-[#18181C] px-2.5 py-1 text-[11px] text-[#D4D4D8] hover:border-[#06B6D4] hover:text-[#F4F1EA] cursor-pointer"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Instant Graphic Stamps + Upload */}
            <div className="rounded-xl border border-white/10 bg-[#121214] p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-sm font-semibold text-[#F4F1EA]">
                  Upload &amp; Curated Stamps
                </h2>
                <label className="inline-flex items-center gap-1.5 rounded-md border border-white/15 px-3 py-1.5 text-[11px] font-medium text-[#F4F1EA] hover:border-[#D4A359] cursor-pointer">
                  <Upload className="h-3.5 w-3.5" />
                  PNG / SVG
                  <input type="file" accept="image/png,image/svg+xml,image/jpeg,image/webp" onChange={handleFileUpload} className="hidden" />
                </label>
              </div>

              <div className="grid grid-cols-3 gap-2">
                {STAMP_PRODUCTS.map((p) => (
                  <button
                    key={p.id}
                    onClick={() => addStamp(p)}
                    className="rounded-md border border-white/10 bg-[#0D0D0F] p-2 text-center hover:border-[#D4A359] cursor-pointer"
                  >
                    <p className="text-[10px] font-semibold text-[#F4F1EA] truncate">
                      {p.name.split(' — ')[0]}
                    </p>
                    <p className="text-[9px] text-[#9CA3AF]">{p.categoryLabel}</p>
                  </button>
                ))}
              </div>

              {/* Typography Tool */}
              <div className="border-t border-white/10 pt-4 space-y-2.5">
                <p className="flex items-center gap-1.5 text-xs font-medium text-[#F4F1EA]">
                  <Type className="h-3.5 w-3.5 text-[#D4A359]" />
                  Add Streetwear Typography
                </p>
                <div className="flex gap-2">
                  <input
                    value={textInput}
                    onChange={(e) => setTextInput(e.target.value)}
                    placeholder="Type text..."
                    className="flex-1 rounded-md border border-white/12 bg-[#0A0A0A] px-3 py-2 text-xs text-[#F4F1EA] focus:border-[#D4A359] focus:outline-none"
                  />
                  <input
                    type="color"
                    value={textColor}
                    onChange={(e) => setTextColor(e.target.value)}
                    aria-label="Text color"
                    className="h-9 w-10 rounded border border-white/15 bg-transparent cursor-pointer"
                  />
                  <button
                    onClick={addTextLayer}
                    className="rounded-md bg-[#F4F1EA] px-3 py-2 text-xs font-semibold text-[#0A0A0A] hover:bg-[#D4A359] cursor-pointer"
                  >
                    Add
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Center Panel: Live Interactive HTML5 Canvas */}
          <div className="flex flex-col items-center lg:col-span-5">
            <div className="w-full max-w-[480px] overflow-hidden rounded-xl border border-white/12 bg-[#0C0C0E]">
              <div className="flex items-center justify-between border-b border-white/10 px-4 py-2.5 text-[11px] font-mono text-[#9CA3AF]">
                <span className="inline-flex items-center gap-1.5">
                  <Move className="h-3 w-3 text-[#06B6D4]" />
                  Drag · Resize corner · Rotate top dot
                </span>
                <span className="text-[#D4A359] tabular-nums">
                  {widthIn}" × {heightIn}"
                </span>
              </div>

              <div
                className="relative select-none"
                onContextMenu={(e) => e.preventDefault()}
              >
                <canvas
                  ref={stageRef}
                  width={STAGE_W}
                  height={STAGE_H}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerUp}
                  onContextMenu={(e) => e.preventDefault()}
                  className="w-full touch-none cursor-grab active:cursor-grabbing"
                />
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 overflow-hidden opacity-[0.14]"
                  style={{
                    backgroundImage: `url("data:image/svg+xml;utf8,${encodeURIComponent(
                      `<svg xmlns='http://www.w3.org/2000/svg' width='220' height='140' viewBox='0 0 220 140'>
                        <text x='110' y='74' fill='%23F4F1EA' font-family='monospace' font-size='11' font-weight='600' letter-spacing='2' text-anchor='middle' transform='rotate(-26 110 70)'>AURA SPACE · PREVIEW</text>
                      </svg>`
                    )}")`,
                    backgroundRepeat: 'repeat',
                  }}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 bg-[#121214] px-4 py-2.5">
                <button
                  onClick={removeDarkBackground}
                  disabled={!activeLayer || activeLayer.type !== 'image'}
                  className="inline-flex items-center gap-1.5 rounded border border-white/14 px-2.5 py-1.5 text-[11px] text-[#F4F1EA] hover:border-[#06B6D4] disabled:opacity-40 cursor-pointer"
                >
                  <Eraser className="h-3 w-3" />
                  Remove Black BG
                </button>

                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() =>
                      activeLayer &&
                      setLayers((prev) =>
                        prev.map((l) =>
                          l.id === activeLayer.id ? { ...l, locked: !l.locked } : l
                        )
                      )
                    }
                    disabled={!activeLayer}
                    className={`inline-flex items-center gap-1 rounded border px-2.5 py-1.5 text-[11px] font-medium disabled:opacity-40 cursor-pointer ${
                      activeLayer?.locked
                        ? 'border-[#D4A359]/60 bg-[#D4A359]/15 text-[#D4A359]'
                        : 'border-white/14 text-[#F4F1EA] hover:border-[#D4A359]'
                    }`}
                  >
                    {activeLayer?.locked ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
                    {activeLayer?.locked ? 'Locked' : 'Lock'}
                  </button>
                  <button
                    onClick={() =>
                      activeLayer &&
                      !activeLayer.locked &&
                      setLayers((prev) =>
                        prev.map((l) =>
                          l.id === activeLayer.id ? { ...l, rotation: (l.rotation + 15) % 360 } : l
                        )
                      )
                    }
                    disabled={!activeLayer || activeLayer.locked}
                    className="inline-flex items-center gap-1 rounded border border-white/14 px-2.5 py-1.5 text-[11px] text-[#F4F1EA] hover:border-[#D4A359] disabled:opacity-40 cursor-pointer"
                  >
                    <RotateCw className="h-3 w-3" />
                    15°
                  </button>
                  <button
                    onClick={() => {
                      if (!activeLayer) return;
                      setLayers((prev) => prev.filter((l) => l.id !== activeLayer.id));
                      setSelectedLayerId(null);
                    }}
                    disabled={!activeLayer}
                    className="inline-flex items-center gap-1 rounded border border-white/14 px-2.5 py-1.5 text-[11px] text-red-300 hover:border-red-400 disabled:opacity-40 cursor-pointer"
                  >
                    <Trash2 className="h-3 w-3" />
                    Delete
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Right Panel: Garment Config & Checkout Module */}
          <div className="space-y-5 lg:col-span-3">
            <div className="rounded-xl border border-white/10 bg-[#121214] p-5 space-y-5">
              <div>
                <label className="text-[11px] font-medium text-[#9CA3AF]">Edition Name</label>
                <input
                  value={designTitle}
                  onChange={(e) => setDesignTitle(e.target.value)}
                  className="mt-1.5 w-full rounded-md border border-white/12 bg-[#0A0A0A] px-3 py-2 text-xs text-[#F4F1EA] focus:border-[#D4A359] focus:outline-none"
                />
              </div>

              {/* Fit & GSM */}
              <div>
                <p className="text-[11px] font-medium text-[#9CA3AF]">Garment Fit &amp; GSM</p>
                <div className="mt-2 space-y-1.5">
                  {FIT_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      onClick={() => setFit(opt.id)}
                      className={`flex w-full items-center justify-between rounded-md border px-3 py-2 text-xs cursor-pointer ${
                        fit === opt.id
                          ? 'border-[#D4A359] bg-[#D4A359]/12 text-[#F4F1EA]'
                          : 'border-white/10 bg-[#0D0D0F] text-[#9CA3AF] hover:text-[#F4F1EA]'
                      }`}
                    >
                      <span>
                        {opt.label} · {opt.gsm} GSM
                      </span>
                      <span className="font-mono tabular-nums">{formatINR(opt.price)}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Color Swatches */}
              <div>
                <p className="text-[11px] font-medium text-[#9CA3AF]">Base Color</p>
                <div className="mt-2 grid grid-cols-3 gap-2">
                  {(['obsidian', 'charcoal', 'bone'] as GarmentColor[]).map((c) => (
                    <button
                      key={c}
                      onClick={() => setColor(c)}
                      className={`flex flex-col items-center gap-1.5 rounded-md border py-2 text-[10px] cursor-pointer ${
                        color === c ? 'border-[#D4A359] bg-white/5 text-[#F4F1EA]' : 'border-white/10 text-[#9CA3AF]'
                      }`}
                    >
                      <span
                        className="h-4 w-4 rounded-full border border-white/25"
                        style={{ backgroundColor: GARMENT_COLOR_HEX[c].hex }}
                      />
                      {c}
                    </button>
                  ))}
                </div>
              </div>

              {/* Print Zone Selector */}
              <div>
                <p className="text-[11px] font-medium text-[#9CA3AF]">Print Zone (Safe Lock)</p>
                <div className="mt-2 grid grid-cols-2 gap-1.5">
                  {(Object.keys(ZONE_BOUNDS) as PrintZone[]).map((z) => (
                    <button
                      key={z}
                      onClick={() => setZone(z)}
                      className={`rounded-md border px-2 py-2 text-[11px] font-medium cursor-pointer ${
                        zone === z
                          ? 'border-[#06B6D4] bg-[#06B6D4]/12 text-[#F4F1EA]'
                          : 'border-white/10 bg-[#0D0D0F] text-[#9CA3AF]'
                      }`}
                    >
                      {PRICING_CONFIG.printZones[z].label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Size Selector */}
              <div>
                <p className="text-[11px] font-medium text-[#9CA3AF]">Size</p>
                <div className="mt-2 grid grid-cols-5 gap-1">
                  {SIZES.map((sz) => (
                    <button
                      key={sz}
                      onClick={() => setSize(sz)}
                      className={`rounded py-1.5 text-xs font-medium cursor-pointer ${
                        size === sz ? 'bg-[#F4F1EA] text-[#0A0A0A]' : 'bg-[#18181C] text-[#9CA3AF]'
                      }`}
                    >
                      {sz}
                    </button>
                  ))}
                </div>
              </div>

              {/* Dynamic Pricing Breakdown */}
              <div className="space-y-1.5 border-t border-white/10 pt-4 text-xs">
                <div className="flex justify-between text-[#9CA3AF]">
                  <span>Base {fitMeta.gsm} GSM Tee</span>
                  <span className="font-mono text-[#F4F1EA] tabular-nums">{formatINR(fitMeta.price)}</span>
                </div>
                <div className="flex justify-between text-[#9CA3AF]">
                  <span>{zoneMeta.label} Print</span>
                  <span className="font-mono text-[#F4F1EA] tabular-nums">
                    + {formatINR(zoneMeta.surcharge)}
                  </span>
                </div>
                {largeAreaExtra > 0 && (
                  <div className="flex justify-between text-[#06B6D4]">
                    <span>Oversized Ink Area</span>
                    <span className="font-mono tabular-nums">+ {formatINR(largeAreaExtra)}</span>
                  </div>
                )}
                <div className="flex justify-between border-t border-white/10 pt-2.5 text-sm font-semibold">
                  <span>Commission Price</span>
                  <span className="font-mono text-[#D4A359] tabular-nums">
                    {formatINR(liveTotalPrice)}
                  </span>
                </div>
              </div>

              {/* Mandatory Rights Confirmation Checkbox */}
              <label className="flex items-start gap-2.5 text-[11px] leading-snug text-[#A1A1AA] cursor-pointer">
                <input
                  type="checkbox"
                  checked={rightsConfirmed}
                  onChange={(e) => setRightsConfirmed(e.target.checked)}
                  className="mt-0.5 accent-[#D4A359]"
                />
                <span>
                  I confirm I own rights to any uploaded artwork and this is a personal, one-off
                  custom commission.
                </span>
              </label>

              <button
                onClick={handleAddCommission}
                className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-[#F4F1EA] py-3 text-sm font-semibold text-[#0A0A0A] hover:bg-[#D4A359] transition-colors cursor-pointer"
              >
                <ShoppingBag className="h-4 w-4" />
                Add Custom Tee
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
