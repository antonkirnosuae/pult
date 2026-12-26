// TAS-1352: React-обёртка живой линии. Один холст — одна или несколько
// струн одного/разных тонов; общий цикл кадров живёт в strandEngine.
import { createContext, useContext, useEffect, useMemo, useRef, type CSSProperties } from "react";
import {
  StrandHandle,
  registerStrand,
  unregisterStrand,
  type StrandGeometry,
  type StrandSpec,
  type StrandTone,
} from "./strandEngine";

/** Настройка «живой фон»: выключена — линии неподвижны, цвет остаётся. */
export const StrandMotionContext = createContext(true);

export type StrandProps = {
  /** Готовые линии (как geo в макете). Если не заданы — одна из geometry/tone. */
  lines?: StrandSpec[];
  geometry?: StrandGeometry;
  tone?: StrandTone;
  /** Синоним tone для читаемости: <Strand status="red" ... />. */
  status?: StrandTone;
  motion?: boolean;
  phone?: boolean;
  axisX?: number;
  rects?: Array<[number, number, number, number]>;
  className?: string;
  style?: CSSProperties;
};

export function Strand(props: StrandProps) {
  const contextMotion = useContext(StrandMotionContext);
  const motion = props.motion ?? contextMotion;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const handleRef = useRef<StrandHandle | null>(null);

  const lines = useMemo<StrandSpec[]>(() => {
    if (props.lines) return props.lines;
    if (!props.geometry) return [];
    const tone = props.tone ?? props.status ?? "none";
    return [{ ...props.geometry, tone, k: "0" }];
  }, [props.lines, props.geometry, props.tone, props.status]);

  const options = useMemo(
    () => ({
      motion,
      ...(props.phone !== undefined ? { phone: props.phone } : {}),
      ...(props.axisX !== undefined ? { axisX: props.axisX } : {}),
      ...(props.rects !== undefined ? { rects: props.rects } : {}),
    }),
    [motion, props.phone, props.axisX, props.rects],
  );

  const linesRef = useRef(lines);
  const optionsRef = useRef(options);
  linesRef.current = lines;
  optionsRef.current = options;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const handle = new StrandHandle(canvas, linesRef.current, optionsRef.current);
    handleRef.current = handle;
    registerStrand(handle);
    return () => {
      if (handleRef.current === handle) handleRef.current = null;
      unregisterStrand(handle);
    };
  }, []);

  useEffect(() => {
    handleRef.current?.update(lines, options);
  }, [lines, options]);

  return (
    <canvas
      ref={canvasRef}
      className={props.className ? `bg ${props.className}` : "bg"}
      style={props.style}
      aria-hidden="true"
    />
  );
}
