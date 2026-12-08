export function CanvasCountSlider({ label, value, max, disabled, onChange }: {
  label: string;
  value: number;
  max: number;
  disabled?: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <label className="cf-field cf-count-slider">
      <span className="cf-field-label">{label} <strong>{value} / {max}</strong></span>
      <input type="range" min={max > 0 ? 1 : 0} max={max} step={1}
        value={value} disabled={disabled || max <= 1}
        onChange={event => onChange(event.currentTarget.valueAsNumber)} />
    </label>
  );
}
