// Names of the look choices (ui/appearance.ts): theme presets, accents, materials and shapes.

import { words } from "./words.ts";

export const looks = words({
  en: {
    presets: { iris: "Iris", ocean: "Ocean", plum: "Plum", graphite: "Graphite" },
    accents: { iris: "Iris", ocean: "Ocean", plum: "Plum", teal: "Teal", pink: "Pink", graphite: "Graphite" },
    materials: {
      soft: "Soft", softNote: "Hairlines and soft shadows",
      matte: "Matte", matteNote: "No shadow, lines only",
      glass: "Glass", glassNote: "Frosted panels over colour",
      liquid: "Liquid glass", liquidNote: "Glass, with a glossy composer",
      grain: "Grain", grainNote: "Fine film noise",
    },
    shapes: { cut: "Cut", round: "Round", square: "Square" },
  },
  zh: {
    presets: { iris: "鸢尾", ocean: "海洋", plum: "梅紫", graphite: "石墨" },
    accents: { iris: "鸢尾", ocean: "海洋", plum: "梅紫", teal: "青绿", pink: "玫红", graphite: "石墨" },
    materials: {
      soft: "柔和", softNote: "细线和柔和的阴影",
      matte: "哑光", matteNote: "没有阴影，只有线条",
      glass: "玻璃", glassNote: "色彩上的磨砂面板",
      liquid: "液态玻璃", liquidNote: "玻璃质感，输入框带光泽",
      grain: "颗粒", grainNote: "细微的胶片颗粒",
    },
    shapes: { cut: "切角", round: "圆角", square: "直角" },
  },
});
