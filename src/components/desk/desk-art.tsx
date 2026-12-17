import type { GRIDS, segments } from "./desk";

declare const __DESK_ART__: {
  size: keyof typeof GRIDS;
  parts: ReturnType<typeof segments>;
}[];

export const DeskArt = () => (
  <div class="desk" aria-hidden="true">
    {__DESK_ART__.map(({ size, parts }) => (
      <pre class={`desk-grid desk-${size}`} data-desk-grid={size} key={size}>
        {parts.map((s, i) =>
          s.led ? (
            <span class="desk-led" key={i}>
              {s.text}
            </span>
          ) : (
            s.text
          ),
        )}
      </pre>
    ))}
  </div>
);
