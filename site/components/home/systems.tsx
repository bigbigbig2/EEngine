import { ArrowUpRight } from "lucide-react";
import { systems, localText } from "@/lib/content/systems";
import type { Locale } from "@/lib/i18n/config";
import { dictionary } from "@/lib/i18n/dictionaries";
import { githubUrl } from "@/lib/routes";

function Schematic({ kind }: { kind: string }) {
  return (
    <div className={`schematic schematic-${kind}`} aria-hidden="true">
      <svg viewBox="0 0 200 65" fill="none">
        {kind === "hierarchy" || kind === "publication" ? (
          <>
            <path d="M100 7V23M100 23H40V38M100 23H160V38M40 38H15V54M40 38H65V54M160 38H135V54M160 38H185V54" />
            <rect x="91" y="2" width="18" height="10" />
            <rect x="31" y="33" width="18" height="10" />
            <rect x="151" y="33" width="18" height="10" />
            <path d="M9 57H21M59 57H71M129 57H141M179 57H191" />
          </>
        ) : kind === "pages" || kind === "cache" ? (
          <>
            {Array.from({ length: 18 }, (_, index) => (
              <rect
                key={index}
                x={16 + (index % 9) * 19}
                y={13 + Math.floor(index / 9) * 22}
                width="14"
                height="16"
                className={[1, 2, 5, 10, 14].includes(index) ? "filled" : ""}
              />
            ))}
            <path d="M17 59H183" strokeDasharray="2 4" />
          </>
        ) : kind === "rays" || kind === "atmosphere" ? (
          <>
            <path d="M12 54H188M100 53L22 8M100 53L63 8M100 53V8M100 53L137 8M100 53L178 8" />
            <path d="M49 53A51 40 0 0 1 151 53M73 53A27 21 0 0 1 127 53" strokeDasharray="2 3" />
            <circle cx="100" cy="53" r="3" className="filled" />
          </>
        ) : kind === "cull" ? (
          <>
            <path d="M12 12L186 32L12 55ZM58 18V49M104 23V43M150 28V38" />
            <rect x="83" y="25" width="12" height="13" className="filled" />
            <path d="M150 8L164 18M164 8L150 18" />
          </>
        ) : (
          <>
            <path d="M12 32H53M76 32H122M146 32H188" />
            <rect x="53" y="18" width="23" height="28" />
            <rect x="122" y="18" width="24" height="28" className="filled" />
            <path d="M54 10H146M54 54H146" strokeDasharray="2 4" />
          </>
        )}
      </svg>
    </div>
  );
}

export function CoreSystems({ locale }: { locale: Locale }) {
  const copy = dictionary(locale).systems;
  return (
    <div className="systems-groups">
      {[0, 1, 2].map((group) => (
        <div className={`system-group system-group-${group}`} key={group}>
          <div className="group-heading mono">
            <span>{copy.groups[group]}</span>
            <span>{group === 0 ? "01 — 03" : group === 1 ? "04 — 06" : "07 — 12"}</span>
          </div>
          <div className="systems-grid">
            {systems.map(
              (system, index) =>
                system.group === group && (
                  <a
                    className="system-card"
                    key={system.id}
                    href={`${githubUrl}/tree/master/${system.source}`}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`${localText(system.title, locale)} — ${copy.source}`}
                  >
                    <div className="system-number mono">
                      {String(index + 1).padStart(2, "0")}
                      <ArrowUpRight size={14} />
                    </div>
                    <Schematic kind={system.schematic} />
                    <h3>{localText(system.title, locale)}</h3>
                    {"experimental" in system && (
                      <span className="experimental-label mono">{copy.experimental}</span>
                    )}
                    <p>{localText(system.text, locale)}</p>
                  </a>
                )
            )}
          </div>
        </div>
      ))}
      <div className="temporal-strip">
        <span className="mono">13 / OUTPUT</span>
        <h3>{copy.temporal}</h3>
        <p className="mono">{copy.temporalText}</p>
      </div>
    </div>
  );
}
