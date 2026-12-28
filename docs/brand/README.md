# corps 品牌套件

| 文件 | 用在哪 |
| --- | --- |
| `icon.svg` | 完整版方形图标 (深底 + 朝左点阵三角: 15 点 1·2·3·4·5 列, 尖端金色主导点)。**≥64px** 用: 头像、应用图标。`docs/images/logo.svg` 是它的拷贝 |
| `icon-small.svg` | 小尺寸版: 同一个三角少一行 (10 点), 点更大更紧。**≤48px** 用: favicon、站点顶栏 / 页脚。`site/assets/logo.svg` 是它的拷贝 |
| `mark.svg` | 仅图形、透明底 (完整版)。已有底色的地方 (深色页脚、徽章、贴纸) |
| `logo-light.svg` / `logo-dark.svg` | 横版主 logo (朝左三角图标 + 棱角字标), 浅底 / 深底各一份。README 顶部用 |
| `png/` | 导出位图: `icon-{512,256,180,64}.png` (完整版) · `icon-{48,32,16}.png` (小尺寸版) · `mark-512.png` · `logo-{light,dark}-880.png` |
| `compare.png` / `preview.png` / `site-preview.png` | 三个变体的对比图 / 现用 logo 的深浅底预览 / 介绍页渲染截图 |
| `alt/` | 备选稿, 不在任何页面使用: `c-dots.svg` 匀 C · `v-cluster.svg` 上一版 V 形簇 · `perspective-grid.svg` 透视方阵 · `grid.svg` · `charge.svg` · `shield-wings.svg` · `v-chevrons.svg` · 更早的 `wedge.svg` · `standard.svg` · `march.svg` · `person-cap.svg` |

色: 品牌绿 `#07C160` · 强调金 `#FFD24A` (透明底 mark 用 `#E5A400`) · 底 `#0F2B1D` · 描边 `#2A4A39` · 字标深墨 `#0F2B1D` / 浅墨 `#E7EEE8`。

**点数与间距 (512 视图)**: 完整版 15 点, 点距 88、点半径 29、主导点半径 37; 小尺寸版 10 点 (4 行), 点距 108、点半径 43、主导点半径 55。≥64px 用完整版, ≤48px 用小尺寸版, 16px 仍认得出 ◀ 轮廓与尖端金点。

改了 SVG 后重新导出 PNG: 用 `playwright` (见 `scripts/shot-setup.sh`) 把 svg 按目标尺寸截成透明底 png; 再拷: `icon-small.svg` → `site/assets/logo.svg`, `icon.svg` → `docs/images/logo.svg`, `icon-512.png` → `docs/images/icon.png`, `icon-32.png` / `icon-180.png` → `site/assets/` 的 `favicon-32.png` / `apple-touch-icon.png`。

**换口味**: 把 `alt/` 里想要的那份拷成 `icon.svg` (再自己做一份对应的 `icon-small.svg`; `mark.svg` / `logo-*.svg` 里内嵌的图标同步换), 重导 PNG, 再按上面拷到 site / docs/images。
