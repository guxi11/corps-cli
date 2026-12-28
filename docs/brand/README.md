# corps 品牌套件

| 文件 | 用在哪 |
| --- | --- |
| `icon.svg` | 完整版方形图标 (深底 + V 形冲锋阵: 顶点 37 点金色主导簇, 两翼 7 点绿簇渐小)。**≥64px** 用: 头像、应用图标。`docs/images/logo.svg` 是它的拷贝 |
| `icon-small.svg` | 小尺寸版: 位置不变, 每个簇简化成一个点。**≤48px** 用: favicon、站点顶栏 / 页脚。`site/assets/logo.svg` 是它的拷贝 |
| `mark.svg` | 仅图形、透明底 (完整版)。已有底色的地方 (深色页脚、徽章、贴纸) |
| `logo-light.svg` / `logo-dark.svg` | 横版主 logo (V 形阵图标 + 棱角字标), 浅底 / 深底各一份。README 顶部用 |
| `png/` | 导出位图: `icon-{512,256,180,64}.png` (完整版) · `icon-{48,32,16}.png` (小尺寸版) · `mark-512.png` · `logo-{light,dark}-880.png` |
| `compare.png` / `preview.png` / `site-preview.png` | 三个变体的对比图 / 现用 logo 的深浅底预览 / 介绍页渲染截图 |
| `alt/` | 备选稿, 不在任何页面使用: `v-charge.svg` V 形冲锋 · `c-arc.svg` C 形弧阵 · `perspective-grid.svg` 透视方阵 · `grid.svg` · `charge.svg` · `shield-wings.svg` · `v-chevrons.svg` · 更早的 `wedge.svg` · `standard.svg` · `march.svg` · `person-cap.svg` |

色: 品牌绿 `#07C160` · 强调金 `#FFD24A` (透明底 mark 用 `#E5A400`) · 底 `#0F2B1D` · 描边 `#2A4A39` · 字标深墨 `#0F2B1D` / 浅墨 `#E7EEE8`。

**簇随尺寸降级的规则**: ≥64px 每个成员是 7 点的六边形小簇、主导是 37 点簇 + 光环; ≤48px 每个簇都收成一个点 (主导 = 大金点, 成员 = 渐小绿点), V 形与领头点在 16px 仍认得出。

改了 SVG 后重新导出 PNG: 用 `playwright` (见 `scripts/shot-setup.sh`) 把 svg 按目标尺寸截成透明底 png; 再拷: `icon-small.svg` → `site/assets/logo.svg`, `icon.svg` → `docs/images/logo.svg`, `icon-512.png` → `docs/images/icon.png`, `icon-32.png` / `icon-180.png` → `site/assets/` 的 `favicon-32.png` / `apple-touch-icon.png`。

**换口味**: 把 `alt/` 里想要的那份拷成 `icon.svg` (并自己做一份对应的 `icon-small.svg`; `mark.svg` / `logo-*.svg` 里内嵌的图标同步换), 重导 PNG, 再按上面拷到 site / docs/images。
