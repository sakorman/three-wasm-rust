# 更新记录

按日期倒序记录功能、修复与验证结果。详细测试范围见 [测试说明](docs/verification.md)。

## 2027-01-02 · 优化 `GaussianPlyScene` WASM 热路径栈帧、冷错误分支与逆协方差复用

- `src/gaussian.rs` 消除 `GaussianPlyScene::prepare_upload_with_encoding` 在 WASM 单遍热循环中的影子栈溢出、冷路径 `String` 析构守卫与重复浮点运算：
  - 新增零堆分配 `Copy` 错误描述 `SplatErr` 与 `finite_f32_err`（通过 `#[cold] #[inline(never)] SplatErr::into_string` 仅在出错边界生成文本），将 `transform_one_splat_camera_space`、`project_one_splat`、`filter_one_screen_covariance`、`clip_coefficients_from_screen_covariance`、`sh_basis`、`evaluate_sh_rgb` 与 `fill_ply_candidates` 热循环改为无析构落盘路径，保证所有错误消息与原有格式逐字一致。
  - 将高阶球谐求值拆为独立 `#[inline(never)] evaluate_sh_rgb_higher`，避免 `[f64; 16]` 基函数栈帧驻留外层准备循环；通过 `conic_and_inverse_from_cov_2d` 同步导出双精度 `inverse` 并由 `clip_coefficients_from_inverse` 直接复用，消除每高斯重复 `det` 与三次除法；在 `fill_ply_candidates` 预检相机深度 `z_cam <= 0`（对背面样本跳过完整 `3×3` 协方差变换），并将排序后 `splat_data` 聚集改为定长 `as_chunks_mut::<15>` 分块直写。
- Apple M5、Node v20.20.2、`arm64`、3 轮预热与 11 轮交替采样（[WASM 热路径优化前后对照](docs/benchmarks/2027-01-02-ply-scene-hotpath.json)，对比基线 `604b5b2` `GaussianPlyScene.prepare_cholesky_upload + take_*`，`512×320`、`32px` 瓦片、半空间裁切，全部 4 组用例 `identicalBytes: true`）：
  - `100,000` SH3（`behind 0%`、保留 `90,000`、`143,308` 条瓦片引用）：`23.311 ms -> 14.625 ms`（`-37.3%`、约 `1.59×`，IQR `[22.79, 23.99]` vs `[13.95, 14.86]`）。
  - `500,000` SH0（`behind 0%`、保留 `450,000`、`716,443` 条瓦片引用）：`135.080 ms -> 84.506 ms`（`-37.4%`、约 `1.60×`，IQR `[120.57, 153.39]` vs `[69.72, 87.63]`）。
  - `500,000` SH3（`behind 0%`、保留 `450,000`、`716,443` 条瓦片引用）：`94.724 ms -> 54.963 ms`（`-42.0%`、约 `1.72×`，IQR `[91.88, 99.52]` vs `[53.44, 55.15]`）。
  - `500,000` SH3（`behind 50%`、保留 `225,000`、`358,170` 条瓦片引用）：`48.360 ms -> 26.813 ms`（`-44.6%`、约 `1.80×`，IQR `[48.11, 49.48]` vs `[26.44, 27.72]`）。
- `cargo fmt --check`、原生与 `wasm32` Clippy、Rust 106 项单元测试（含 `SplatErr` SH 重合错误验证）、`npm run build`（WASM 发行构建、TypeScript strict、Vite 生产构建）、Node 151 项集成测试与 26 项 Gaussian PLY / 光栅 / 滤波裁切 / `demo` Chromium 浏览器测试（其中 `gaussian-filtered-clip (full)` 首轮随长跑遇宿主机休眠超时，单独重跑 `2/2` 通过 `4.0s` / `24.2s`；其余无关浏览器用例未重复运行）通过。已知限制：`z_cam <= 0` 预检跳过相机后方高斯的 `3×3` 协方差变换溢出与正定性复检（构造期已校验模型协方差有限正定，有效样本仍执行完整变换校验）。
- WASM 投影与背面提前剔除及栈优化参考 [mkkellogg/GaussianSplats3D](https://github.com/mkkellogg/GaussianSplats3D) 与 [BladeTransformerLLC/gauzilla](https://github.com/BladeTransformerLLC/gauzilla) 的 CPU/WASM 预剔除实践；未引入外部代码，基准均为本机 Node 实测。

## 2026-12-30 · 新增 WASM 驻留场景 `GaussianPlyScene` 与顺序 SH 单遍直采上传

- `src/gaussian.rs` 抽取 `evaluate_sh_rgb`、`conic_from_cov_2d`、`cholesky_from_conic` 与 `bin_tile_bounds_with_scratch`（复用 `TileBinScratch`），新增并经 `web/engine/index.ts` 导出 `GaussianPlyScene` 与 `GaussianPreparedUpload`，消除原每帧通过 `prepareGaussianPlyForThreeCamera` 将静态 PLY 属性与 SH 系数反复跨 JS/WASM 边界拷贝、分块回传 JS 再二次打包上传的开销：
  - `GaussianPlyScene::new` 一次性校验并驻留静态 `centers`、`covariances`、`opacities`、`sh_coefficients` 与 `sh_degree`；`prepare_upload`（二次型圆锥）与 `prepare_cholesky_upload`（直出 Cholesky 圆锥因子）在单遍顺序遍历中完成 `opacity < cutoff` 跳过、相机空间变换、支持深度裁剪、投影与低通滤波、视口剔除、半空间裁切系数、`conic` 计算与按源序顺序读取的 SH 求值，写入可复用 `cand_records` 后统一做基数深度排序、重排写入与瓦片分箱，避免深度排序后随机下标跳跃读取 SH 表导致的缓存抖动。
- `web/engine/GaussianUploadBuffers.ts`、`web/engine/GaussianRasterRenderer.ts` 与 `web/engine/GaussianPlyRenderer.ts` 联动升级：`GaussianPlyRenderer` 改由 `GaussianPlyScene::prepare_cholesky_upload` 生成独占输出并经 `GaussianRasterRenderer::updateOwnedCholesky` / `GaussianUploadBuffers::adoptOwnedCholesky` 零克隆接管（保留上下文恢复副本），公开 `GaussianUploadBuffers.update` 对外部输入仍保持完整校验与克隆语义。
- Apple M5、Node v20.20.2、`arm64`、3 轮预热与 11 轮交替采样（[移动视角 PLY 驻留场景与直采上传对照](docs/benchmarks/2026-12-30-ply-scene-upload.json)，对比基线 `8fd4119` `prepareGaussianPlyForThreeCamera + packGaussianRasterUpload + GaussianUploadBuffers.update`，`512×320`、`32px` 瓦片、半空间裁切、桩 WebGL 上下文，且二次型与 Cholesky 输出 `identicalBytes: true` 逐字节一致）：
  - `100,000` SH3（保留 `90,000`、`143,308` 条瓦片引用）：基线中位数 `30.604 ms` 降至 `16.469 ms`（`-46.2%`、约 `1.86×`，IQR `[30.26, 32.08]` vs `[15.97, 16.70]`，`sceneInitMs = 4.762 ms`）。
  - `500,000` SH0（保留 `450,000`、`716,443` 条瓦片引用）：基线中位数 `111.667 ms` 降至 `90.892 ms`（`-18.6%`、约 `1.23×`，IQR `[110.30, 133.98]` vs `[88.82, 98.34]`，`sceneInitMs = 2.811 ms`）。
  - `500,000` SH3（保留 `450,000`、`716,443` 条瓦片引用）：基线中位数 `181.319 ms` 降至 `101.603 ms`（`-44.0%`、约 `1.78×`，IQR `[173.20, 185.52]` vs `[99.65, 106.35]`，`sceneInitMs = 19.925 ms`）。
- Rust 106 项单元测试（含 `GaussianPlyScene` 二次型/Cholesky 差分与 scratch 复用）、`cargo fmt --check`、原生与 WASM Clippy、Node 151 项集成测试（含 `GaussianPlyScene` 全流程差分与 `adoptOwnedCholesky` 校验）、24 项 Gaussian PLY / 光栅 / `demo` Chromium 浏览器测试（含逐视角缓存复用、上下文恢复、GPU 间接绘制与 SH0–SH3 穿心回归，其余无关浏览器用例未重复运行）、TypeScript strict、WASM 发行构建与 Vite 生产构建通过。已知限制：`GaussianPlyScene` 在 WASM 线性内存中保留静态模型与可复用工作区直至 `clear()` / `dispose()` / `.free()` 释放；`adoptOwnedCholesky` 仅接收 Rust 已校验的独占 Cholesky 输出。
- 驻留场景属性缓冲与顺序评估思路参考 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/) 与 [PlayCanvas SuperSplat](https://github.com/playcanvas/supersplat) 的静态场景常驻模型；未引入外部代码，基准均为本机 Node + stub GL 实测。

## 2026-12-29 · 新增两级场景 BVH（`SceneBvh`）与引擎坐标拾取映射（`Engine.pick`）

- `src/bounds.rs` 抽取 `ray_interval_f64`，`src/ray.rs` 复用 `build_bvh_node` 与抽取后的 `refit_bvh_nodes` 实现并经 `web/engine/index.ts` 导出 `SceneBvh`：
  - `add_geometry` / `update_geometry_positions` / `replace_geometry` 管理共享 `TriangleBvh` BLAS 并在几何更新时原子标记 `tlas_dirty`；`set_instances` / `refit` / `rebuild` 利用 `bounds::transform_aabb` 计算世界 AABB 并构建或自底向上 refit 8 桶 SAH TLAS，预计算各实例 `f64` 3×3 仿射逆矩阵与平移（退化/奇异实例自动跳过而不阻塞其余有效实例），配合 `SceneSnapshot` 阻止过时 `SceneGraph` 查询。
  - `closest_hit` 与 `ray_hits_batch`（支持至多 `100,000` 条射线）按近子包围盒优先栈序遍历 TLAS 并即时收缩 `t_best`，以 `f64` 将世界射线转换至局部坐标调用 `TriangleBvh` 且按距离与实例/三角形序号确定性破平局，返回 `[instance_index, triangle_index, t, w0, w1, w2]`（未命中返回 `[-1, 0, 0, 0, 0, 0]`）。
- `web/engine/Engine.ts` 与 `web/engine/types.ts` 新增懒加载 `Engine.pick(...) -> ScenePickHit | null`，将拾取结果映射为 `{ instance, node, geometry, material, triangle, distance, weights, point }`，在 `updateGeometry` / `replaceGeometry` / `frame`（存在世界矩阵变更时）同步维护并在 `dispose()` 时释放，未调用 `pick` 时保持原有渲染路径零额外开销。
- Apple M5、Node v20.20.2、`arm64`、3 轮预热与 9 轮采样（[两级场景 BVH 与线性 AABB+BLAS 对照](docs/benchmarks/2026-12-29-scene-bvh.json)，对比基线 `f66947c` `world_aabbs + ray_aabb_intervals` 线性扫盒及 JS 逆变换后逐命中调用 `TriangleBvh.closest_hit`，256 条世界空间射线、旋转/缩放/镜像混合实例，`cull_back_faces = true`，`singleEqualsBatch: true`、`idMatches: true`、`firstMismatch: null`）：
  - `256` 实例（`255` 个 TLAS 节点、`348,160` 有效三角形、`64` 次命中）：基线中位数 `1.026 ms`，`SceneBvh.closest_hit` 累计 `0.174 ms`（约 `5.9×`）、`ray_hits_batch` `0.092 ms`（约 `11.2×`），TLAS 重建 `0.082 ms`、refit `0.022 ms`；与基线 JS `f32` 局部射线量化路径最大 `t` 差 `6.39e-7`（`SceneBvh` 保留全 `f64` 局部射线变换）；原 `TriangleBvh.closest_hit` `0.080 → 0.078 ms`（无退化）。
  - `1,024` 实例（`1,023` 个 TLAS 节点、`1,392,640` 有效三角形、`104` 次命中）：基线中位数 `3.089 ms`，`SceneBvh.closest_hit` `0.191 ms`（约 `16.2×`）、`ray_hits_batch` `0.115 ms`（约 `26.9×`），TLAS 重建 `0.366 ms`、refit `0.086 ms`；最大 `t` 差 `4.04e-6`；原 `TriangleBvh.closest_hit` `0.079 → 0.077 ms`（无退化）。
- Rust 105 项单元测试（含层级仿射变换、负行列式镜像、零缩放退化、动画 refit、几何变形/替换及过时状态拒绝）、rustfmt、原生与 WASM Clippy、Node 149 项集成测试、16 项空间查询/镜像/资源 Chromium 浏览器测试（含 `Engine.pick` 命中、更新、几何替换与资源快照校验）、TypeScript strict、WASM 发行构建与 Vite 生产构建通过。已知限制：`SceneBvh` 仅覆盖索引三角网格并由 `Engine.pick` 懒构建；实例大幅重排后仅调用 `refit` 可能降低 SAH 质量，可调用 `rebuild` 恢复；负行列式镜像实例沿用引擎 `mirrors` 前向面渲染语义，以翻面后可见正面为准。
- 两级 TLAS/BLAS 与世界到局部射线变换参考 Pharr、Jakob、Humphreys《[Physically Based Rendering（第 4 版）](https://pbr-book.org/4ed/Primitives_and_Intersection_Acceleration/Bounding_Volume_Hierarchies)》的 `TransformedPrimitive` / `BVHAggregate` 设计与 Wald（2007）[SAH BVH 构建](https://doi.org/10.1109/RT.2007.4342598)。

## 2026-12-28 · 新增索引三角形 SAH BVH 构建、动态 refit 与批量最近命中查询

- `src/ray.rs` 新增并经 `web/engine/index.ts` 导出 `TriangleBvh`，在保持精确双精度水位线求交及原有 `ray_triangle_hits` 接口语义不变的前提下解决高面数三角网格线性拾取开销：
  - `new TriangleBvh(positions, indices)` 校验有限 xyz 顶点坐标、越界索引与至多 `100,000` 个三角形，采用 8 桶 SAH（`BVH_LEAF_MAX = 4`、深树中位数回退）在局部空间构建扁平二进制包围盒树并将图元按叶节点连续重排；`node_count` / `triangle_count` 暴露只读树规模。
  - `closest_hit` 与 `ray_hits_batch`（支持至多 `100,000` 条射线与全批预校验）利用 `bounds::ray_interval` 保守外扩边界按近子节点优先栈序遍历，并以严格 `>` 剪枝保留深度平局时的索引一致顺序，与 `ray_triangle_hits` 线性扫描逐项最近命中完全一致；`update_positions` 对拓扑不变的变形网格执行 O(N) 自底向上包围盒 refit，输入非法时事务性保持原状态不变。
  - 因 `intersect_triangle` 被多处复用后触发了 `core::array::try_map` 栈溢出、`ray_triangle_hits` 内联回退，显式标记 `#[inline(always)]` 并展开 `[ray.project(a), ray.project(b), ray.project(c)]` 消除回归。
- Apple M5、Node v20.20.2、`arm64`、3 轮预热与 9 轮采样（[射线 BVH 与线性扫描对照](docs/benchmarks/2026-12-28-ray-bvh.json)，对比基线 `8d0e931` `ray_triangle_hits`，256 条射线、`cull_back_faces = true`、`179` 次命中，`identicalHits: true`）：
  - `9,800` 三角形（`5,627` 个节点）：基线线性中位数 `20.015 ms`、当前线性 `19.913 ms`、`closest_hit` 累计 `0.161 ms`（约 `124×`）、`ray_hits_batch` 批量 `0.074 ms`（约 `270×`）；BVH 构建 `3.105 ms`，`update_positions` refit `0.101 ms`。
  - `51,200` 三角形（`30,147` 个节点）：基线线性中位数 `104.92 ms`、当前线性 `103.448 ms`、`closest_hit` 累计 `0.224 ms`（约 `468×`）、`ray_hits_batch` 批量 `0.106 ms`（约 `990×`）；BVH 构建 `19.079 ms`，`update_positions` refit `0.533 ms`。
- Rust 103 项单元测试、rustfmt、原生与 WASM Clippy、Node 148 项集成测试（含 `TriangleBvh` 与线性扫描/平局/refit/越界校验差分）、11 项空间查询 Chromium 浏览器测试（含 `TriangleBvh` 命中、运动 refit 与 `.free()` 释放）、TypeScript strict、WASM 发行构建与 Vite 生产构建通过。已知限制：`TriangleBvh` 目前面向单对象局部坐标系及拓扑不变网格，`update_positions` 对大幅离散形变仅做包围盒 refit（需时由调用方重建），多实例场景坐标变换与对象 ID 映射待后续接入。
- Binned SAH 构建与线性 refit 设计对照 Wald《[On fast Construction of SAH-based Bounding Volume Hierarchies](https://doi.org/10.1109/RT.2007.4342598)》（IEEE RT '07，2007）及 [svenstaro/bvh（MIT）](https://github.com/svenstaro/bvh)；未引入外部依赖，求交精度与既有公开接口不变。

## 2026-12-26 · 新增稀疏瓦片 ID 的 GPU 间接寻址提交路径并对照像素与调用开销

- `GaussianRasterRenderer.drawTiles` 原 `'cpu'` 路径对每段连续局部 ID 调用 `forEachTileBatch`，在深度排序后空间分散的场景中每个非连续参考均触发一次 `bindAttributes`（7 次 `vertexAttribPointer`）与 `drawArraysInstanced`。现在为 `GaussianRasterRenderer` 与 `GaussianPlyRenderer` 增加可选配置 `tileSubmission?: 'cpu' | 'gpu-indirect'`（默认仍为 `'cpu'`，保持原有测试与零额外显存占用路径不变）：
  - `GaussianUploadBuffers` 新增可选参数 `gpuStorage`（默认 `true`）及只读复制接口 `copySplatTexels` / `copyTiles`，在 `'gpu-indirect'` 模式下复用同一 CPU 验证、Cholesky 编码与上下文恢复副本而不分配冗余 `ARRAY_BUFFER` VBO。
  - `'gpu-indirect'` 路径在 `GaussianRasterRenderer` 内将 Cholesky 编码后的 `15×f32` 记录填充为 `RGBA32F` 二维纹理（每高斯 4 纹素，按 `min(recordCount, min(1024, floor(MAX_TEXTURE_SIZE / 4)))` 对齐行宽并复用容量执行 `texSubImage2D`），仅把局部瓦片 ID 序列上传至独立 `ARRAY_BUFFER`；`drawTiles` 对每个与外部裁剪矩形相交的非空瓦片仅执行 1 次 `scissor`、1 次 `vertexAttribIPointer(UNSIGNED_INT)` 与 1 次 `drawArraysInstanced`，`draw` 通过 `vertexAttribI4ui(0, 0, 0, 0, 0)` 与 `gl_InstanceID` 从同一 `RGBA32F` 纹理读取记录；同步保存与恢复 `ACTIVE_TEXTURE`、`TEXTURE_BINDING_2D` 及 `UNPACK_*` 像素解包状态，并在上下文丢失/恢复、`clear()` 与 `dispose()` 时同步重建或清理纹理与缓冲。
- Apple M5、Chromium 无头（`--enable-unsafe-swiftshader`）、512×320 视口、32px 瓦片（160 瓦片）、3 轮预热与 9 轮 AB/BA 交替采样（[CPU 与 GPU 间接路径对照](docs/benchmarks/2026-12-26-gpu-tile-indirect.json)，含 `drawTiles` 提交耗时 `submitMedianMs` 与 `1×1 readPixels` 同步屏障后总帧耗时 `syncMedianMs`，不含准备与打包）：
  - 8,000 项（22,085 条瓦片引用）：`'cpu'` 提交中位数 `4.5 ms` / 同步 `240.8 ms`，`20,279` 次绘制、`141,932` 次属性绑定、上传 `480,000 B`；`'gpu-indirect'` 提交中位数 `0.4 ms`（`-91.1%`）/ 同步 `223.5 ms`（`-7.2%`），`137` 次绘制（`-99.3%`）、`137` 次属性绑定（`-99.9%`）、上传 `600,340 B`（`512,000 B` 纹理 + `88,340 B` 瓦片 ID，GPU 容量 `524,288 + 88,340 B`），RGBA 像素 SHA-256 一致、`glError: 0`。
  - 30,000 项（82,826 条瓦片引用）：`'cpu'` 提交中位数 `18.7 ms` / 同步 `906.0 ms`，`76,223` 次绘制、`533,561` 次属性绑定、上传 `1,800,000 B`；`'gpu-indirect'` 提交中位数 `0.4 ms`（`-97.9%`）/ 同步 `832.1 ms`（`-8.2%`），`139` 次绘制（`-99.8%`）、`139` 次属性绑定（`-99.97%`）、上传 `2,251,304 B`（`1,920,000 B` 纹理 + `331,304 B` 瓦片 ID，GPU 容量 `1,966,080 + 331,304 B`），RGBA 像素 SHA-256 一致、`glError: 0`。
- 147 项 Node 集成测试（含 `gpuStorage = false`、`copySplatTexels` 与 `copyTiles` 回归）、16 项 Chromium 浏览器测试（含新增 `gaussian-gpu-indirect.spec.ts` 覆盖 >1024 项多行 `RGBA32F` 布局、全屏/瓦片/外部 scissor 像素 0 差异、状态隔离、非瓦片切换清理、上下文丢失恢复与 `clear`/`dispose`）、TypeScript strict、WASM 发行构建与 Vite 生产构建通过。已知限制：SwiftShader 无头环境未暴露 `EXT_disjoint_timer_query_webgl2`，真机独立 GPU 耗时暂未验证；`'gpu-indirect'` 因 `RGBA32F` 每高斯 16 浮点对齐与片上瓦片 ID 缓冲使上传字节增加约 25%，且在软件光栅器下总帧耗时仍主要受片元着色主导。
- WebGL2 纹理间接取址与局部 ID 实例化设计对照 [PlayCanvas Engine 的 GSplat 纹理缓冲设计（MIT）](https://github.com/playcanvas/engine) 与 [WebSplatter（arXiv:2602.03207，2026）](https://arxiv.org/abs/2602.03207)；此处使用纯核心 WebGL2 `RGBA32F` `texelFetch` 与 `u32` 实例属性，未修改默认 `'cpu'` 路径与既有着色数学。

## 2026-12-25 · 精简 Rust/WASM 高斯 SH、相机协方差变换、瓦片分箱与裁剪准备热路径

- `src/gaussian.rs` 多处热循环存在可消除分支、重复乘法与间接排序开销：
  - `gaussian_sh_colors`（1–3 阶）原在 16 基函数内层逐三元组检查 `is_finite()`；现移至累加之后仅对非有限 `rgb` 回扫 `splat_coefficients` 定位 `"Gaussian SH coefficient is non-finite at splat {index}"`（利用 IEEE-754 非有限传播保证 `NaN`/`Inf` 在零基项下也不漏报），同时保留原有 `finite_f32` 溢出报错。
  - `transform_one_splat_camera_space` 原对每个高斯以 3×3 嵌套乘法展开 `R * covariance * Rᵀ`（54 次浮点乘），且输出协方差再调用含多余 `is_finite()` 检查的 `valid_camera_covariance`；现提取中间矩阵 `M = linear * covariance`（降为 27 次浮点乘），复用短路式行列式辅助函数 `valid_camera_covariance_finite` 验证 f32 正定性。
  - `bin_tile_indices` 将每项的 `Range<usize>` + 末项 `% columns` 整数取余替换为紧凑 `[x0, y0, row_width, row_height]`（`[u32; 4]`）边界并在 `reference_count == 0` 时直接返回全零偏移表。
  - `prepare_supported_raster` 预分配 `order` 容量；在开启 `has_clip_plane` 时改为排序前按连续候选顺序计算 `cand_clips` 并通过间接入参索引排序后单趟归并写入 `clip_coefficients`，减少排序后跨 `cov_at` / `filtered_chunks` 的随机访存；`gaussian_prepare_ply_raster` 复用首遍验证循环统计 `opacity >= cutoff` 上界预分配 `supported` / `supported_centers` / `supported_covs`，消除向量倍增重分配。
- Apple M5、Node 20.20.2、五轮预热与十五轮 AB/BA 交替采样（独立 WASM 实例对比基线 `2345c27`，[WASM 准备热路径对照](docs/benchmarks/2026-12-25-wasm-prepare-sh.json)，`identicalOutput: true`；同实现 `2345c27` 控制组 6 项中位数偏差为 `-0.25%` 至 `+1.39%`）：
  - `gaussian_sh_colors`（3 阶）：10 万项 `5.144→4.464 ms`（-13.21%，IQR `[4.97, 5.19]` 对 `[4.38, 4.54]`），34.3 万项 `17.425→15.280 ms`（-12.31%，IQR `[16.96, 17.65]` 对 `[15.01, 16.01]`）。
  - `gaussian_transform_camera_space`（50 万项）：`15.973→15.135 ms`（-5.25%，IQR `[15.81, 16.35]` 对 `[15.05, 15.31]`）。
  - `gaussian_tile_bins`（34.3 万保留项，512×320、32px 瓦片）：`6.813→6.466 ms`（-5.09%，IQR `[6.66, 6.88]` 对 `[6.38, 6.50]`）。
  - `gaussian_prepare_raster`（50 万项、含裁剪与 32px 瓦片）：`55.132→51.946 ms`（-5.78%，IQR `[53.36, 56.91]` 对 `[49.98, 53.36]`）；`gaussian_prepare_ply_raster`（同条件含裁剪与瓦片）：`65.907→64.852 ms`（-1.60%，IQR `[64.90, 67.04]` 对 `[63.51, 65.81]`）。
- 101 项 Rust 单元测试（含新增零基项非有限 SH 与溢出、零引用瓦片分箱及深度平局裁剪排序一致回归）、146 项 Node 集成测试、13 项 Chromium 高斯准备/布局/渲染器/上下文恢复/裁剪与瓦片浏览器测试、rustfmt、原生与 WASM Clippy、TypeScript strict 与 Vite 生产构建通过。已知限制：`prepare_supported_raster` 预计算 `cand_clips` 与索引深度表会增加约 6.8 MB 峰值临时缓冲（于返回前释放），`gaussian_prepare_ply_raster` 在未开启裁剪或高剔除率场景下收益仍受两遍输入校验主导；真实端到端连续镜头移动帧耗时尚未单独重测。
- 紧凑分箱边界布局及浏览器端 3DGS CPU 准备开销对照 [Brush（Apache-2.0）](https://github.com/ArthurBrussee/brush)、[gsplat（Apache-2.0）](https://github.com/nerfstudio-project/gsplat) 与 [WebSplatter（arXiv:2602.03207，2026）](https://arxiv.org/abs/2602.03207)；此处未改变任何公开 API、`f64` 中间精度或异常错误类型。

## 2026-12-24 · 内联高斯上传打包校验并精简瓦片引用范围检查

- `packGaussianRasterUpload` 过去在逐高斯循环中按记录调用闭包 `checkOriginalId(index)`、4–7 次 `checkFinite(...)` 与 6 次 `finiteF32(...)`（重复 `Math.fround` 调用），且在每次迭代多次解引用 `prepared` 属性；`copyGaussianRasterTiles` 在内层百万级瓦片引用循环中也重复索引 `tiles.packed` 并对 `Uint32Array` 逐项执行 `(id >>> 0) !== id`。现在在 `web/engine/gaussian.ts` 中预先解构输入数组并将 `originalIds` 密集位图/回退集合判重内联到循环（保持与 `screenCenters` 等标量校验一致的逐项异常优先级），内联标量有限性检查并以 `Float32Array` 写入舍入后的就地溢出校验替代 `checkFinite`/`finiteF32` 调用（逆协方差维持原有 `yy / det`、`xx / det` 除法舍入顺序）；`web/engine/gaussianTiles.ts` 中的 `copyGaussianRasterTiles` 缓存 `packed` 引用并在 `packed instanceof Uint32Array` 时省略逐项无符号整数转型检查。
- Apple M5、Node 20.20.2、三轮预热与九轮 AB/BA 交替采样（对比基线 `b8871a9`，[50 万项原始对照](docs/benchmarks/2026-12-24-upload-pack.json)，合成 PLY 准备视图，含模拟 WebGL 缓冲 `cholesky` 编码与 `cpu` 瓦片存储，不含 PLY 解码、光栅准备与真实 GPU 上传）：
  - 10 万项（保留 68,572 项）`packGaussianRasterUpload` 整幅 / 32px 瓦片（267,813 条引用）中位数由 3.85→1.60 ms（-58.4%） / 3.70→1.93 ms（-47.8%）；同实现控制组 `pack` 为 3.53→3.99 / 3.91→3.88 ms。
  - 50 万项（保留 342,857 项）`packGaussianRasterUpload` 整幅 / 32px 瓦片（1,339,179 条引用）中位数由 18.10→7.91 ms（-56.3%） / 19.34→9.89 ms（-48.9%）；同实现 50 万项控制组 `pack` 为 18.17→17.53 / 19.53→19.34 ms。全部对照组 `identicalOutput: true`、`unchangedInput: true`（输出 SHA-256 逐字节一致）。
  - 同脚本紧随其后的 `GaussianUploadBuffers.update` 未改变实现，50 万项对照组为 8.72→9.96 / 11.26→12.44 ms（50 万项同实现控制组为 9.15→10.10 / 11.53→13.28 ms，10 万项优化对照为 1.83→1.77 / 2.31→2.27 ms），属同条件基准尾部运行波动范围。
- 146 项 Node 测试（含新增各标量字段异常下标及非 `Uint32Array` 瓦片小数/负引用回归）、14 项 Chromium 高斯打包/逆协方差/准备/上传/瓦片校验与 PLY 渲染浏览器测试、TypeScript strict、WASM 发行构建与 Vite 生产构建通过。已知限制：打包仍需按完整可见集分配 `15×f32` `splatData` 并额外执行一次瓦片复制（随后上传阶段再克隆一次，尚未合并静态或无拷贝路径），且真实浏览器端到端帧耗时与 GC 峰值尚未单独测量。复现命令：`npx tsx tests/benchmarks/gaussian-upload-pack.ts b8871a9 500000 9`。
- 紧凑类型化缓冲直接写入与浏览端上传预处理开销控制对照 [Spark 的 PackedSplats（MIT）](https://github.com/sparkjsdev/spark/blob/main/src/PackedSplats.ts) 与 [WebSplatter（arXiv:2602.03207，2026）](https://arxiv.org/abs/2602.03207)；此处未改变 `15×f32` 打包格式、异常处理语义或所有权拷贝隔离。

## 2026-12-23 · 分块收集 PLY 保留高阶 SH 属性并跳过 0 阶 WASM 往返

- `prepareGaussianPlyForThreeCamera` 过去在 `shDegree === 0` 时仍分配并收集全部保留高斯的 `centers` 与 `shCoefficients` 再跨越 WASM 边界调用 `gaussian_sh_colors`；在 `shDegree >= 1` 时也整批分配最多 65.8 MB（50 万项 SH3 保留 342,857 项）的临时 `coefficients` 数组并在 JS 中按 3 浮点数步进拷贝，随后一次性复制到 WASM 内存；`validateSource` 对至多 2,400 万个 `shCoefficients` 分量也以单元素循环调用 `Number.isFinite`。现在：
  - `validateSource` 对 `opacities`、`colors` 和 `shCoefficients` 改用 4 路展开区间检查并在命中非法值时回退精确索引扫描，保持原有错误位置与提示文案；
  - `shDegree === 0` 直接按保留 ID 从 `source.shCoefficients` 计算非负线性 RGB 并检查 `f32` 溢出，省去 `centers`/`coefficients` 临时分配与 WASM 往返；
  - `shDegree >= 1` 改用上限 `GAUSSIAN_PLY_SH_CHUNK_SIZE = 8192` 的分块工作区循环送入 `gaussian_sh_colors`（SH3 临时缓冲由 65.8 MB 降至 1.57 MB，并通过 `rethrowWithSplatOffset` 保持全局保留下标报错），1/3 阶且 8 字节对齐时借助 `Float64Array` 视图按 6/24 个双字展开收集，避免逐三元组循环开销与尾部 `.subarray()` 调用。
- Apple M5、Node 20.20.2、三轮预热与九轮 AB/BA 交替采样（对比基线 `94cd64a`，[50 万项原始对照](docs/benchmarks/2026-12-23-ply-view.json)，同步 PLY 视图准备，不含解码、上传与 GPU；`94cd64a` 同实现 50 万项控制组 4 组偏差均在 1% 内：SH0 `69.19→68.92 / 74.06→73.31 ms`，SH3 `141.50→141.39 / 146.64→146.52 ms`）：
  - 10 万项（保留 68,572 项）整幅 / 32px 瓦片中位数：SH0 由 15.36→12.97 / 14.49→13.31 ms（-15.5% / -8.2%），SH3 由 27.56→21.78 / 29.41→23.13 ms（-21.0% / -21.4%）。
  - 50 万项（保留 342,857 项）整幅 / 32px 瓦片中位数：SH0 由 75.23→68.48 / 76.94→71.07 ms（-9.0% / -7.6%），SH3 由 159.36→122.70 / 164.31→127.98 ms（-23.0% / -22.1%）。所有对照组输出逐项一致、源数据不变，直接源码切片均为 0 B。
- 145 项 Node 测试（含新增跨 8,192 分块 SH3 边界、`coincides with splat 8195` 全局错误下标及尾部非有限校验回归）、12 项 Chromium 高斯 PLY 布局/视图准备/颜色剔除/渲染器/上下文恢复与视口上限浏览器测试、TypeScript strict、WASM 发行构建与 Vite 生产构建通过。已知限制：SH3 50 万项分 42 块调用 `gaussian_sh_colors` 使 `wasm-bindgen` 内部返回胶水 `HEAPF32.subarray` 次数由 10 升至 51（调用方数组切片仍为 0）；WASM 几何变换/光栅准备（约 63 ms）及连续移动视角下的浏览器端到端帧耗时与 GC 峰值尚未单独优化与测量。复现命令：`npx tsx tests/benchmarks/ply-view.ts 94cd64a 500000 9`。
- 紧凑类型化缓冲分块与 SH 属性局部化访问对照 [Brush（Apache-2.0）](https://github.com/ArthurBrussee/brush)、[gsplat（Apache-2.0）](https://github.com/nerfstudio-project/gsplat) 与 [Spark（MIT）](https://github.com/sparkjsdev/spark/blob/main/src/PackedSplats.ts)；此处保持全部原有公开接口及 `f64` SH 求值精度不变。

## 2026-12-22 · 展开 PLY 行解码属性读取并预展开高阶 SH 偏移表

- `GaussianPlyDecoder.decode` 过去在逐顶点循环内为 14 个必选属性执行小循环读取 `PlyProperty` 对象、对 `DataView.getFloat32` 返回值重复调用 `finiteF32`（包含多余 `Math.fround`）并通过 `values` 暂存表再逐通道拷贝，对高阶 `f_rest_*` 也逐标量嵌套查询通道/基函数属性并调用 `finiteF32`。现在在循环外预提取 14 个字节偏移并构建系数主序 `Int32Array` 扁平偏移表 `restOffsets`，热循环中直接以标量局部变量读取 `DataView.getFloat32`、按 RGB 三元组展开高阶 SH 读取、合并有限性判断并直接写入目标 `Float32Array`（`f64→f32` 在写入类型化数组时等价舍入并随后检查溢出），仅在触发非有限异常时回扫 `required`/`sh.rest` 保留原有字段名、出错顺序与 `scratchBytes` 语义。
- Apple M5、Node 20.20.2、三轮预热与九轮 AB/BA 交替采样（对比基线 `69b1833`，[50 万项原始对照](docs/benchmarks/2026-12-22-ply-decode.json)，同步 PLY 解码含输出数组分配与 WASM 协方差分块计算，不含 I/O、视图准备与 GPU；`69b1833` 同实现控制组 10 万项 SH0/SH3 为 10.84→10.41 / 22.92→23.06 ms，50 万项为 59.37→60.86 / 116.27→114.82 ms）：
  - 10 万项非对齐混合布局中位数：SH0 由 10.30→6.65 ms（-35.4%），SH3 由 27.51→13.45 ms（-51.1%）。
  - 50 万项非对齐混合布局（SH0 `32,500,420` B / SH3 `122,501,535` B）中位数：SH0 由 51.38→33.58 ms（-34.6%），SH3 由 111.51→62.42 ms（-44.0%）。两组全部输出与基线逐字节一致。
- 144 项 Node 测试（含 `GaussianPlyDecoder` 分块内存/scratch 与非法字段顺序回归）、10 项 Chromium PLY 布局/渲染器/恢复与视口上限浏览器测试、TypeScript strict、WASM 发行构建与 Vite 生产构建通过。已知限制：同步解码仍需预先分配完整 `ArrayBuffer` 并在单线程执行（未涉及流式分片或 Worker 解析），且约 21 ms（50 万项）的 WASM 对数尺度/四元数转协方差计算未在本项调整；尚未测量浏览器真实 `.ply` 文件端到端加载与 GC 峰值。复现命令：`npx tsx tests/benchmarks/ply-decode.ts 69b1833 500000 9`。
- 浏览器端 PLY 属性偏移预映射与 `DataView` 扁平化读取对照 [PlayCanvas Engine 的 PLY 解析器（MIT）](https://github.com/playcanvas/engine) 与 [GaussianSplats3D（MIT）](https://github.com/mkkellogg/GaussianSplats3D)；此处仅优化既有同步解码路径与错误回溯逻辑，未引入外部依赖或压缩格式。

## 2026-12-21 · 优化高斯深度基数排序为单遍直方图、常数字节跳过与键值打包

- `src/gaussian.rs` 中的 `gaussian_depth_order`、`gaussian_tile_depth_order` 与 `prepare_supported_raster` 过去分别执行固定四轮 8-bit LSB 基数排序，每轮重新计算直方图并间接查表 `depths[id]` 共 8 次，瓦片与视图准备路径还在每轮末尾整段 `copy_from_slice` 回写。现在三处统一复用共享实现：先单次线性遍历构建全部四个字节位的直方图并以首元素桶计数 `O(1)` 跳过全员相同的常数字节位；0 个活跃字节位直接返回，1 个活跃字节位单轮散布并零拷贝返回（瓦片按切片回写），2–4 个活跃字节位在首轮散布时打包 `(key << 32 | id)` 为紧凑 `u64`，后续中间轮次在双缓冲间顺序 ping-pong 消除对 `depths[]` 的随机间接访存，末轮直接将 `id` 散布写回 `order` 且无需额外拷贝；瓦片排序在各瓦片间复用同一 `DepthSortScratch`。
- Apple M5、Node 20.20.2、五轮预热与九轮 AB/BA 交替采样（独立 WASM 实例对比基线 `5d03d2f`，[50 万项原始对照](docs/benchmarks/2026-12-21-sort-radix.json)，同步排序 API 含输入校验与 JS/WASM 复制，不含投影、上传与 GPU；50 万项同构建控制组 12 组偏差在 `-3.3%` 至 `+1.6%` 内）：
  - 50 万项全局 / 瓦片（489 瓦片）中位数：`equal` 3.76→1.68 / 3.46→1.26 ms，`sorted` 4.75→3.31 / 4.86→2.37 ms，`late-inversion` 4.86→3.15 / 4.79→2.38 ms，`adjacent` 7.05→2.19 / 3.85→1.71 ms，`camera-range` 6.79→3.99 / 5.78→3.50 ms，`wide` 9.32→6.80 / 7.68→6.17 ms（全部 12 组提升 19.6%–68.9%，无退化）。
  - 10 万项全局 / 瓦片（98 瓦片）同样在全部 12 组提升 19.4%–68.0%（如 `camera-range` 1.28→0.79 / 1.19→0.72 ms，`wide` 1.60→1.27 / 1.49→1.20 ms）。全部结果与独立稳定 JS 排序逐项一致且输入不变。
  - 50 万项合成 PLY（保留 342,857 项）调用 `gaussian_prepare_ply_raster` 对比 `5d03d2f` WASM：整幅 65.18→63.73 ms（-2.2%），32px 瓦片 70.77→68.64 ms（-3.0%）。
- 98 项 Rust 单元测试（含新增 0/1/2/3/4 活跃字节位及递减长度瓦片 `DepthSortScratch` 复用测试）、144 项 Node 测试、18 项 Chromium 高斯排序/瓦片/准备/PLY 绘制与混合浏览器测试、rustfmt、原生与 WASM Clippy、TypeScript strict 与生产构建通过。已知限制：活跃字节位 `≥ 3` 时全局排序临时需要最多 `2 × N × 8` 字节的 `u64` 打包缓冲（50 万项约 8 MB，返回后释放但 WASM 线性内存不会自动归还宿主机；瓦片排序仅按最大单瓦片长度分配并复用），且尚未测量真实模型连续移动视角下的端到端帧耗时与浏览器 GC。复现命令：`npx tsx tests/benchmarks/save-sort-baseline.ts <dir>` 后运行 `npx tsx tests/benchmarks/gaussian-sort.ts <dir> 500000 9`。
- 浮点键字节级跳过与单遍直方图基数排序思路参考 [radsort（MIT / Apache-2.0）](https://github.com/JakubValtar/radsort)；浏览器端 3DGS 排序瓶颈与架构背景见 [WebSplatter（arXiv:2602.03207，2026）](https://arxiv.org/abs/2602.03207)；此处未引入外部 crate、GPU 计算着色器或近似免排序，仍保持确定性全 `f32` 稳定排序。

## 2026-12-18 · 合并高斯上传校验、拷贝与 Cholesky 编码为单次遍历

- `GaussianUploadBuffers` 内部的 `cloneUpload` 过去对 `upload.splatData` 依次执行三遍线性遍历：先按 15 元组外加内层有限性循环校验属性并重复索引，再调用 `slice()` 整段复制 `Float32Array`，最后再遍历全部记录计算并写回 `cholesky` 编码参数。现在在预先校验长度和唯一 `originalIds` 后，改用单次遍历按寄存器局部变量顺序读取 15 个分量、保持原有异常顺序完成校验、按目标编码写入新分配的 `Float32Array` 并在 `cholesky` 模式下直接以原 `f32` 乘积残差公式写入分解结果，避免三次遍历和中间回写。
- Apple M5、Node 20.20.2、三轮预热与九轮 AB/BA 交替采样（对比基线 `2630bc3`，[原始对照](docs/benchmarks/2026-12-18-upload-clone.json)，合成 PLY 准备视图，含模拟 WebGL 缓冲 `cholesky` 编码与 `cpu` 瓦片存储，不含 PLY 解码、光栅准备与真实 GPU 上传）：10 万项（保留 68,572 项）`GaussianUploadBuffers.update` 整幅/瓦片中位数由 3.37→1.75 / 3.83→2.19 ms（同实现 10 万项控制组为 3.55→3.37 / 3.96→3.97 ms）；50 万项（保留 342,857 项，瓦片含 1,339,179 条引用）由 17.93→9.16 / 20.59→12.15 ms，打包阶段基本持平（17.74→17.25 / 19.91→19.69 ms），前后输出 SHA-256 逐字节一致且输入不变。
- 144 项 Node 测试（含 `GaussianUploadBuffers` Cholesky 边界精度与异常优先级校验）、16 项 Chromium 高斯上传/瓦片存储与校验/Cholesky/PLY 绘制与上下文恢复浏览器测试、TypeScript strict、WASM 发行构建与 Vite 生产构建通过。尚未单独测量连续移动视角下的端到端浏览器 GC 峰值与真机 GPU 上传叠加耗时。复现命令为 `npx tsx tests/benchmarks/gaussian-upload-pack.ts 2630bc3 500000 9`。
- 紧凑单遍写入与浏览端 3DGS 上传内存开销控制对照 [Spark 的 PackedSplats（MIT）](https://github.com/sparkjsdev/spark/blob/main/src/PackedSplats.ts) 与 [WebSplatter（arXiv:2602.03207，2026）](https://arxiv.org/abs/2602.03207)；此处未更改 `15×f32` 打包布局或引入 GPU 计算，仍保持完整深拷贝与同步校验语义。

## 2026-12-17 · 合并 PLY 相机空间变换与光栅准备并顺序求值 SH

- `prepareGaussianPlyForThreeCamera` 过去先调用 `gaussian_transform_camera_space` 返回全部 `N` 项的 `9×f32` 打包数组，再在 JS 拆分并在 `prepareGaussianRaster` 中重新复制进 WASM 并重复校验协方差；`gaussian_sh_colors` 也对每个高斯按颜色通道执行三次跨步遍历，JS 侧逐标量拷贝 SH 系数。现在 `src/gaussian.rs` 新增共享的 `prepare_supported_raster` 与 `gaussian_prepare_ply_raster`，在单次 WASM 调用内完成整批变换校验并仅保留支持范围内候选进入投影与分箱；`gaussian_sh_colors` 增加 0 阶快速路径并对 1–3 阶改为单次顺序 RGB 累加（保持逐基函数 `f64` 累加顺序）；`GaussianPly.ts` 改用融合入口并按 RGB 三元组步进收集可见 SH 系数。
- Apple M5、Node 20.20.2、三轮预热与九轮 AB/BA 交替采样（对比基线 `c619b6f`，[原始对照](docs/benchmarks/2026-12-17-ply-fused-sh.json)，同步 PLY 视图准备，不含解码、上传与 GPU；基准两侧共用已更新的 WASM，因此该对照隔离 `gaussian_prepare_ply_raster` 与 RGB 三元组收集收益）：10 万项（保留 68,572 项）SH0 整幅/瓦片中位数由 13.43→12.59 / 14.41→13.67 ms，SH3 由 28.38→25.82 / 30.01→27.48 ms；50 万项（保留 342,857 项）SH0 为 74.87→69.81 / 79.31→74.57 ms，SH3 为 155.73→143.10 / 160.46→147.08 ms（`c619b6f` 当时使用旧 WASM 为 106.57 / 107.06 / 201.63 / 207.68 ms）。所有组输出逐项一致且源数据不变。
- 97 项 Rust（含新增融合 PLY 准备与非正定已剔除项拒绝测试）、144 项 Node、30 项 Chromium 高斯 PLY 与准备浏览器测试、原生与 WASM Clippy、rustfmt、TypeScript strict 和生产构建通过。尚未测量真实模型、连续移动视角下的浏览器 GC 峰值与端到端帧耗时。复现命令为 `npx tsx tests/benchmarks/ply-view.ts c619b6f 500000 9`。
- Rust/WASM 管线与 SH 属性访问对照 [Brush（Apache-2.0）](https://github.com/ArthurBrussee/brush) 与 [WebSplatter（arXiv:2602.03207，2026）](https://arxiv.org/abs/2602.03207)；此处未引入 GPU 着色或多线程，仍保持同步 CPU/WASM 接口与 `f64` 中间校验精度。

## 2026-12-16 · 合并高斯光栅视图准备到单次 WASM 调用

- `prepareGaussianRaster` 过去分 8–9 次跨越 JS/WASM 边界依次筛选、投影、滤波、求范围、视口裁剪、排序、计算裁切系数和瓦片分箱，中间在 JS 侧做 9 次 `gather` 重排和多次数组拆分；`gaussian_filtered_halfspace_clip_coefficients` 还会为保留项重新投影与滤波二维协方差；`prepareGaussianPlyForThreeCamera` 也会重复校验并收集将被 SH 求值覆盖的源颜色。现在 `src/gaussian.rs` 新增共享内部单高斯计算单元和 `gaussian_prepare_raster` / `GaussianPreparedRaster`，在一次 WASM 调用内完成整条准备链路并直接复用已滤波的二维协方差求裁切系数；PLY 准备不再向光栅准备重复传入源颜色（仍由 `validateSource` 校验），独立 WASM 导出接口全部保留。
- Apple M5、Node 20.20.2、三轮预热与九轮 AB/BA 交替采样（对比基线 `ab98d4c`，[原始对照](docs/benchmarks/2026-12-16-fused-prepare.json)，合成 PLY 视图准备，不含解码、上传与 GPU）：10 万项（保留 68,572 项）SH0 整幅/瓦片中位数由 20.73→17.22 / 23.55→18.17 ms，SH3 由 37.38→31.83 / 40.03→34.63 ms；50 万项（保留 342,857 项）SH0 为 126.36→106.57 / 121.34→107.06 ms，SH3 为 224.94→201.63 / 220.25→207.68 ms；独立 `prepareGaussianRaster`（含颜色、裁切与 32px 瓦片）在 10 万/50 万项由 14.33→10.77 / 76.10→63.27 ms，前后输出逐项一致且源数据不变。
- 96 项 Rust（含新增融合与分步流水线逐位一致及输入校验测试）、144 项 Node、30 项 Chromium 高斯准备与绘制浏览器测试、原生与 WASM Clippy、rustfmt、TypeScript strict 和生产构建通过。尚未测量连续移动视角下的真实模型端到端帧耗时与浏览器 GC 峰值。复现命令为 `npx tsx tests/benchmarks/ply-view.ts ab98d4c 500000 9`。
- 几何筛选先于外观属性读取以减少无效传输的思路参考 [CLM（ASPLOS 2026，arXiv:2511.04951）](https://arxiv.org/abs/2511.04951) 与 [WebSplatter（arXiv:2602.03207，2026）](https://arxiv.org/abs/2602.03207) 的分阶段剔除管线；此处仅在既有 CPU/WASM 管线内合并调用并复用中间协方差，未引入 GPU 计算或外部代码。

## 2026-12-15 · 高斯上传打包与瓦片校验去除临时数组和集合哈希

- `packGaussianRasterUpload` 过去在循环内为每条高斯分配 2–3 个临时 JS 数组再调用 `Float32Array.set`，并使用 `Set` 校验原始 ID 唯一性；`copyGaussianRasterTiles` 与 `GaussianUploadBuffers` 克隆校验也分别在每个瓦片和每次上传中使用 `Set`。现在改为直接按偏移写入 `Float32Array`，对 `≤ 1,048,576` 的密集 `Uint32Array` 原始 ID 改用位图查重（超限回退 `Set`），瓦片去重改用可复用的 `Uint32Array` 瓦片标记表（空引用跳过分配），保留原有异常顺序与完整深拷贝语义。
- Apple M5、Node 20.20.2、三轮预热与九轮 AB/BA 交替采样（[原始对照](docs/benchmarks/2026-12-15-upload-pack.json)，合成 PLY 准备视图，含模拟 WebGL 缓冲 `cholesky` 编码与 `cpu` 瓦片存储，不含真实 GPU 上传、光栅化与 GC 峰值）：10 万项（保留 68,572 项）整幅/瓦片打包中位数由 13.99→7.37 / 27.60→6.64 ms，上传缓冲更新由 7.41→4.13 / 17.89→6.83 ms（同实现控制组为 14.17→17.82 / 30.93→30.25 与 7.65→7.26 / 17.70→16.44 ms）；50 万项（保留 342,857 项，瓦片含 1,339,179 条引用）打包由 108.95→31.58 / 143.23→36.22 ms，上传缓冲更新由 56.64→28.85 / 95.52→28.96 ms，前后输出 SHA-256 逐字节一致且输入不变。
- 95 项 Rust、144 项 Node（含新增超大稀疏 ID、空瓦片引用与异常优先级回归）、24 项 Chromium 高斯浏览器测试、Rust fmt/clippy、TypeScript strict 与生产构建通过。尚未测量真实模型、连续移动视角下的浏览器 GC 与端到端帧耗时。复现命令为 `npx tsx tests/benchmarks/gaussian-upload-pack.ts f9cc15d 500000 9`。
- 直接写入类型化数组可对照 [Spark 的 PackedSplats（MIT）](https://github.com/sparkjsdev/spark/blob/main/src/PackedSplats.ts)；浏览器 3DGS 的内存与位图开销控制背景见 [WebSplatter（arXiv:2602.03207，2026）](https://arxiv.org/abs/2602.03207)。

## 2026-12-09 · 高斯绘制直接读取当前顶点缓冲区

- PLY 视图缓存命中和光栅绘制过去都会创建一份上传状态快照，只为检查或绑定顶点缓冲区。现在两处直接读取当前 WebGL 句柄，上下文恢复后使用重建的缓冲区。调用方仍可按需查询完整快照。
- Chromium 在同一 64×48 视图连续绘制 64 帧，全屏和瓦片模式各自创建的上传快照均从 127 份降至 0 份。两种模式各上传一次，每帧 RGBA 与重新准备的参考图逐字节一致。上传失败重试、缓冲区释放及上下文恢复测试通过。帧耗时与 GC 尚未测量。复现命令为 `npx playwright test tests/browser/gaussian-ply-{renderer,recovery}.spec.ts`。
- WebGL 资源可用性检查可参照 [Spark 的排序纹理初始化修复（MIT）](https://github.com/sparkjsdev/spark/commit/a8ee0cb9489d7afad2d8511170632a5459789024)。移动视角下预处理与排序结果的跨帧复用见 [CaT-GS（CVPR 2026）](https://openaccess.thecvf.com/content/CVPR2026/papers/Zhang_CaT-GS_Efficient_3DGS_Rendering_for_Large-Scale_Scenes_with_Inter-frame_Caching_CVPR_2026_paper.pdf)。

## 2026-12-08 · 跳过裁剪框与视口无交集的高斯绘制

- 过去空裁剪区域仍会触发全屏绘制，瓦片路径也会切换并恢复 WebGL 状态。现在两条路径在验证参数和资源后先求交集，空区域直接返回 0。PLY 帧统计按实际提交数记录，已准备的记录数单独保留。
- Chromium 的 3 条记录用例中，全屏提交从 1 次降至 0 次，`submittedReferences` 从 3 降至 0。画布和离屏帧缓冲共 20 组裁剪对照逐字节一致。该判断仅覆盖视口裁剪，视图变化时仍需准备和上传数据。复现命令为 `npx playwright test tests/browser/gaussian-scissor.spec.ts tests/browser/gaussian-ply-renderer.spec.ts`。
- 裁剪边界见 [Khronos glScissor](https://registry.khronos.org/OpenGL-Refpages/es3.0/html/glScissor.xhtml)，空提交处理可对照 [Three.js r187（MIT）](https://github.com/mrdoob/three.js/blob/r187/src/renderers/webgl/WebGLBufferRenderer.js#L19-L25)。进一步按遮挡关系剔除高斯的研究见 [Eurographics 2026](https://diglib.eg.org/items/e87f07bc-8702-4c07-aabf-b4bc205a75b1)。

## 2026-12-07 · 同一高斯瓦片的多个批次共用裁剪框

- 过去每个实例批次都会重新计算并设置裁剪框。现在只在进入新瓦片时设置，绘制结束或抛错后恢复调用方的裁剪状态。
- Chromium 在 35×27 视口中绘制 6 个瓦片，每个瓦片包含两个批次。计入恢复操作，`gl.scissor` 从 13 次降至 7 次。画布和离屏帧缓冲共 20 组裁剪对照均与全屏参考逐字节一致。节省的调用数取决于每个瓦片的批次数，帧耗时尚未测量。复现命令为 `npx playwright test tests/browser/gaussian-scissor.spec.ts`。
- 裁剪状态复用可对照 [Three.js r187（MIT）](https://github.com/mrdoob/three.js/blob/r187/src/renderers/webgl/WebGLState.js#L1144-L1151)。瓦片内分批光栅化见 [HiGS](https://arxiv.org/abs/2611.31918)。

## 2026-12-05 · 每个高斯 VAO 只初始化一次实例属性

- 过去切换记录偏移时会重复启用属性并设置实例步进。现在每个顶点数组对象（VAO）首次绘制时配置 7 个属性，后续只更新属性指针。上下文恢复后，新 VAO 会重新初始化。
- Chromium 的 256×192 用例中，初始化后的 124 次瓦片绘制将 `enableVertexAttribArray` 和 `vertexAttribDivisor` 从各 343 次降至各 0 次。首次上传、重复上传及上下文恢复后，瓦片结果均与全屏参考逐字节一致。统计仅覆盖 WebGL 调用次数。复现命令为 `npx playwright test tests/browser/gaussian-tile-storage.spec.ts`。
- 属性状态复用可对照 [Three.js r187（MIT）](https://github.com/mrdoob/three.js/blob/r187/src/renderers/webgl/WebGLBindingStates.js#L267-L278)。高斯分批光栅化的研究背景见 [HiGS](https://arxiv.org/abs/2611.31918)。

## 2026-12-04 · 复用相邻高斯瓦片批次的实例属性绑定

- 过去每个批次都会重新设置 7 个实例属性。现在同一次瓦片绘制中，只有首条高斯记录的位置变化时才重新绑定。各批次仍单独设置裁剪框和实例数。
- Chromium 的 256×192 用例中，124 次绘制只需设置 49 组属性，`vertexAttribPointer` 调用从 868 次降至 343 次。首次上传、再次上传和上下文恢复后，瓦片结果均与全屏参考逐字节一致，共 10,358 个可见像素。节省的调用数取决于批次顺序，帧耗时尚未测量。复现命令为 `npx playwright test tests/browser/gaussian-tile-storage.spec.ts`。
- WebGL 属性绑定复用可对照 [Three.js r187（MIT）](https://github.com/mrdoob/three.js/blob/r187/src/renderers/webgl/WebGLBindingStates.js#L15-L42)。高斯瓦片与批次划分见 [HiGS（2026-11-24）](https://arxiv.org/abs/2611.31918)。

## 2026-12-03 · 修复高斯绘制覆盖其他颜色附件的混合状态

- 同一 WebGL2 上下文为多个颜色附件分别设置混合时，高斯绘制曾把附件 0 的混合开关、方程和因子写回全部附件，导致后续绘制颜色错误。支持 `OES_draw_buffers_indexed` 时，现在只配置和恢复输出 0。无扩展时继续使用标准混合接口。
- Chromium 中，附件 1 的参考像素为 RGBA `[128,64,128,127]`，旧实现绘制高斯后读回 `[64,0,64,64]`。修复后，全屏和瓦片路径在正常返回及注入异常后，后续绘制均与参考像素逐字节一致。该用例验证共享上下文中的状态隔离，高斯仍只写一个颜色输出。复现命令为 `npx playwright test tests/browser/gaussian-blending.spec.ts`。
- 按附件设置混合可对照 [WebGL 扩展规范](https://registry.khronos.org/webgl/extensions/OES_draw_buffers_indexed/) 与 [Babylon.js 9.38.1 的实现（Apache-2.0）](https://github.com/BabylonJS/Babylon.js/blob/9.38.1/packages/dev/core/src/States/alphaCullingState.ts#L174-L211)。使用多个混合目标的透明度算法见 [Weighted Blended Order-Independent Transparency](https://jcgt.org/published/0002/02/09/)。

## 2026-12-02 · 跳过裁剪框外的高斯瓦片

- 局部绘制原先会读取整个网格的高斯引用并生成批次，再丢弃裁剪框外的批次。现在先求裁剪框与视口的交集，只读取相交瓦片，边缘瓦片仍按像素裁剪。
- 在 35×27 视口、3×2 瓦片的 Chromium 用例中，裁剪框覆盖一个完整瓦片时，CPU 批次回调从 6 次降至 1 次，空交集从 6 次降至 0 次。画布和离屏帧缓冲各测试 10 组裁剪设置，瓦片绘制与全屏参考绘制的 RGBA 逐字节相同。本次只计批次，帧耗时尚未测量。复现命令为 `npx playwright test tests/browser/gaussian-scissor.spec.ts`。
- 相关设计可参见 [gsplat 的 CUDA 瓦片掩码（Apache-2.0）](https://github.com/nerfstudio-project/gsplat/blob/512d366b67073d77ca099ede742683c165dfc23b/gsplat/cuda/csrc/RasterizeToPixels3DGSSerialBatchFwd.cu#L135-L145) 和 [HiGS 的瓦片与批次划分（2026-11-24）](https://arxiv.org/abs/2611.31918)。

## 2026-12-01 · 跳过空高斯视图的 WebGL 提交

- 全屏绘制没有高斯记录、或瓦片绘制没有引用时，光栅器在完成视口、资源及适用的瓦片网格检查后直接返回。已有记录但瓦片引用为空的视图也会跳过遍历。
- Chromium 在 32×32 固定视口中，两条空绘制路径各自的 WebGL 状态查询从 19 次降至 0 次，程序绑定从 2 次降至 0 次。全屏路径省去一次零实例绘制，瓦片路径省去一次批次遍历。目标像素逐通道一致，重新上传可见高斯后正常绘制。数据仅统计绘制阶段的调用次数。复现命令为 `npx playwright test tests/browser/gaussian-empty-draw.spec.ts`。
- 零实例处理可对照 [Three.js r187 的 WebGL 实现（MIT）](https://github.com/mrdoob/three.js/blob/r187/src/renderers/webgl/WebGLBufferRenderer.js#L19-L24)。瓦片批次的组织方式见 [HiGS（2026-11-24）](https://arxiv.org/abs/2611.31918)。

## 2026-11-30 · 压缩高斯分箱的候选范围表

- 每个候选的矩形覆盖范围只保存按行编号的两个端点，空区间表示未命中。WASM32 上每项从 20 字节降为 8 字节。写入阶段按网格列数还原行宽，保留瓦片内的候选顺序。
- 100 万候选中仅 1,000 个命中时，分箱后的 WASM 线性内存容量从 39.44 MiB 降至 28.00 MiB，全部命中时从 43.31 MiB 降至 31.88 MiB。另一个 4 候选、400 万引用的对照前后均为 24.13 MiB。三个合成场景分别在独立 Node 进程中测量，每组前后输出的偏移、ID 及 SHA-256 均一致。构建 WASM 后运行 `npx tsx tests/benchmarks/gaussian-tile-memory.ts sparse` 可复测，另两个参数为 `visible` 和 `overlap`。
- Chromium 对照场景有 1,124 个可见像素，瓦片绘制与全屏绘制逐通道相同。按有效投影数分配存储的另一种做法见 [gsplat 的 CUDA 实现（Apache-2.0）](https://github.com/nerfstudio-project/gsplat/blob/2d1cb505a63365f7211cac5f648a376b0699b2d0/gsplat/cuda/csrc/ProjectionEWA3DGSPacked.cu)。分层瓦片和有界批次见 [HiGS](https://arxiv.org/abs/2611.31918)。

## 2026-11-27 · 减少高斯瓦片分箱的临时内存

- 分箱时直接将偏移和高斯 ID 写入返回数组，瓦片计数表复用为写入游标，省去临时 ID 表及末尾的整表复制。
- 100 万瓦片、400 万条引用的合成用例中，两个独立 Node 进程均从 1,114,112 字节的 WASM 线性内存启动。分箱后容量从旧实现的 45,416,448 字节降至 25,296,896 字节。两份 20,000,004 字节输出的 SHA-256 相同，逐项验证了偏移及候选顺序。该指标仅覆盖此输入下的 WASM 线性内存容量。构建 WASM 后运行 `npx tsx tests/benchmarks/gaussian-tile-memory.ts` 可复测。
- Chromium 合成场景中，瓦片与全屏排序绘制的 RGBA 通道差异为 0，均含 1,124 个可见像素。分配策略可对照 [gsplat 的交集计数和写入实现（Apache-2.0）](https://github.com/nerfstudio-project/gsplat/blob/81c13e668250fd5c3e78f1d87058b4ac071ebb31/gsplat/cuda/csrc/IntersectTile.cu)。分层瓦片的另一种组织方式见 [HiGS（2026-11-24）](https://arxiv.org/abs/2611.31918)。

## 2026-11-26 · 修复高斯深度排序误收非法瓦片数

- 单瓦片排序曾将 `1.5`、`2³²+1` 和 `1−2³²` 都当作 1，按错误的网格解释偏移表。现在 WASM 入口先校验原始数值，只接受 1 到 1,000,000 的整数。打包数组仍需调用方提供原网格的瓦片数。
- Node 回归覆盖回绕、小数、非有限值及 100 万空瓦片。Chromium 固定场景中，按瓦片排序与全屏排序的 RGBA 通道差异为 0，跳过排序的对照有 1,651 个通道值不同。复现命令为 `npx tsx --test tests/gaussian-tiles.test.ts` 和 `npx playwright test tests/browser/gaussian-tiles.spec.ts`。
- JavaScript 整数转换见 [WebAssembly 接口规范](https://www.w3.org/TR/wasm-js-api/)。瓦片编号与局部深度区间可对照 [gsplat CUDA 实现（Apache-2.0）](https://github.com/nerfstudio-project/gsplat/blob/81c13e668250fd5c3e78f1d87058b4ac071ebb31/gsplat/cuda/csrc/IntersectTile.cu)及 [TileGS 论文](https://arxiv.org/abs/2609.03613)。

## 2026-11-25 · 修复高斯瓦片尺寸回绕和视口边缘误剔除

- 在 64×48 视口中，瓦片边长 `2³²+16` 曾在 WASM 入口回绕为 16，生成 4×3 网格，导致按 1×1 网格上传失败。现在按传入的正安全整数分块，超出 100 万瓦片的网格在分配前被拒绝。
- 视口宽高按双精度传入剔除函数。宽度为 `2³²+64` 时，左边缘恰好接触视口右边的高斯现在会保留，视口缩小一像素后才被剔除。大尺寸用例验证 CPU 准备阶段，实际绘制受设备视口上限约束。
- Chromium 中，64×48 的三高斯 PLY 单瓦片绘制提交 3 条引用，与全屏绘制的 12,288 个 RGBA 通道值逐一相同。95 项 Rust、16 项相关 Node、4 项浏览器测试、严格类型检查和生产构建通过。像素对照可用 `npx playwright test -g "a tile larger than u32"` 复现。
- 数值转换依据 [WebAssembly JavaScript 接口规范](https://www.w3.org/TR/wasm-js-api/Overview.html)。瓦片偏移的整数宽度可参阅 [gsplat 的 CUDA 实现（Apache-2.0）](https://github.com/nerfstudio-project/gsplat/commit/81c13e668250fd5c3e78f1d87058b4ac071ebb31)，瓦片内的深度分组见 [TileGS 论文](https://arxiv.org/abs/2609.03613)。

## 2026-11-24 · 修复卸载高斯瓦片索引时的 WebGL 错误

- 调用方将瓦片缓冲绑定到当前 VAO 后，切换为无瓦片视图曾触发 `INVALID_OPERATION`（1282）。上传器现在只恢复本次写入目标的绑定。移除瓦片会释放旧缓冲，让当前 VAO 的索引绑定清空。上传瓦片时，调用方自己的索引绑定仍可恢复。
- Chromium 在相同切换步骤下返回 `NO_ERROR`（0），原 VAO 继续有效，上下文恢复后可读回正确的高斯记录。9 项 Node、9 项浏览器回归、严格类型检查与生产构建通过。验证范围为 WebGL2 缓冲生命周期。复现命令为 `npx playwright test tests/browser/gaussian-upload.spec.ts -g "reuse capacity"`。
- 删除后绑定的行为依据 [Khronos WebGL 规范](https://registry.khronos.org/webgl/specs/latest/1.0/#5.3)。相关实现见 [PlayCanvas v2.24.3 的缓冲销毁逻辑](https://github.com/playcanvas/engine/blob/v2.24.3/src/platform/graphics/webgl/webgl-buffer.js)（MIT）。高斯瓦片缓存的生命周期研究可参阅 [BoundedGS](https://arxiv.org/abs/2610.34233)，其评估对象为训练管线。

## 2026-11-23 · 省去未使用的瓦片 GPU 上传

- 高斯光栅 pass 按 CPU 瓦片表提交实例，之前仍额外创建、更新和恢复一份未被读取的 GPU 瓦片缓冲；现在仅上传记录。瓦片校验、CPU 恢复副本、局部顺序和绘制策略保持一致。独立 `GaussianUploadBuffers` 默认仍上传瓦片，新增 `cpu` 存储选项；光栅 pass 的快照不再提供 `tileBuffer`，逻辑 `tileBytes` 保留。
- 256×192 合成用例含四条记录、192 个瓦片与 128 条引用：首次上传、同容量更新及恢复均由两次写入、1,524 字节降为一次、240 字节，VBO 容量同步减少 1,284 字节。CPU 副本仍为 1,540 字节；前后 RGBA SHA-256 相同，10,358 个可见像素，全屏/瓦片与恢复后的通道差异均为零。[原始对照](docs/benchmarks/2026-11-23-tile-storage.json)记录调用和容量，不代表实际显存、耗时或帧率收益。
- 9 项 Node、14 项 Chromium 回归、TypeScript strict 与生产构建通过；覆盖默认 GPU 模式兼容、分配失败重试、非法瓦片拒绝、调用方数组隔离、VAO 清理、上下文恢复及卸载。64 帧 PLY 瓦片缓存用例由两次写入减为一次，逐帧重算对照由 128 次减为 64 次，像素一致。该 pass 尚未接入主页，尚未验证其他浏览器和真实模型性能；复现见[测试说明](docs/verification.md#高斯瓦片上传)。
- 上传设计对照 [SceneView v4.68.0 的 SplatBuffers](https://github.com/sceneview/sceneview/blob/v4.68.0/sceneview/src/main/java/io/github/sceneview/splat/SplatBuffers.kt#L202)（2026-11-11，Apache-2.0）：其 GPU 间接寻址需要顺序纹理，本项目当前 CPU 提交无需索引 VBO。近期研究 [MatrixSplat §4.4](https://arxiv.org/html/2611.15153v1#S4.SS4)（2026-11-11）按需读取特征以降低存储压力，但依赖 GPU MMA 与不同的合成公式，未移植到 WebGL2；未引入外部代码或论文性能数字。

## 2026-11-22 · 高斯视口尺寸预检

- 全屏、瓦片与 PLY 绘制入口按当前 WebGL `MAX_VIEWPORT_DIMS` 拒绝超限尺寸，避免硬件静默截小或整数转换回绕后，着色器仍按原尺寸定位像素。Chromium 设备上限 8192 的负对照中，单高斯宽度 64/16384/4294967360 分别产生 551/60/0 个有色像素，均未报告 GL 错误；现在后两者明确拒绝。
- PLY 在准备和上传前预检，非法尺寸不替换已有 CPU/GPU 视图或缓存键。设备上限随 program/VAO 生命周期缓存，上下文恢复时重新读取；静止帧不增加上限查询，上传失败仍可在同一上下文重试。
- 20 项相关 Node、12 项 Chromium、TypeScript strict 与生产构建通过。新增回归检查两个轴的上限等值、上限加一、32 位回绕、原像素与调用方状态不变、零上传/绘制、恢复后的新上限及释放。正常尺寸与恢复后的 RGBA 差异均为零；测试使用合成输入与 Chromium，尚未覆盖其他浏览器/硬件，不宣称性能收益。复现见[测试说明](docs/verification.md#高斯视口上限)。
- 行为依据 [Khronos glViewport](https://github.com/KhronosGroup/OpenGL-Refpages/blob/main/es3.0/glViewport.xml) 的静默截小规则；接口对照 [PlayCanvas WebGL setViewport](https://github.com/playcanvas/engine/blob/373bc26396975e18f0bb6cedf77fb2a9adce5786/src/platform/graphics/webgl/webgl-graphics-device.js#L1294)（核对 2026-11-17 版本，MIT）。未引入外部实现代码；本项不改变高斯数量、精度、排序或光栅公式。

## 2026-11-21 · 独立排序基准与退化检查

- 新增 Rust/WASM 排序 API 对照：分别载入已保存的基线与当前构建，固定输入并按 AB/BA 交替计时；覆盖相等/正负零、有序、末尾逆序、相邻 f32、相机深度范围和宽范围正负数，以及全局/瓦片两种接口。每次结果对照独立的稳定 JS 排序，核对输入哈希；记录构建哈希和全部样本，区分排序 API 与完整准备、GPU 和帧间隔。
- 10 万/50 万项共 24 组对照，均与稳定排序一致、输入不变。相同构建的独立实例控制和恢复原实现后的控制均通过，控制组最大中位耗时偏差约 4.94%。新增基线保存工具拒绝覆盖已有目录及未提交的 Rust 输入；仍需先执行 `npm run build:wasm`，源码哈希不能替代构建来源验证。
- 有序快捷路径未纳入引擎：相等/有序全局排序在两种规模下减少约 62%–70% API 耗时，但末尾逆序增加约 6.6%–6.7%，部分瓦片样本增加约 6.6%–8.5%。生产排序已恢复，不能宣称项目获得这些速度收益。[原始对照](docs/benchmarks/2026-11-21-sort-api.json)和[候选补丁](docs/benchmarks/2026-11-21-ordered-sort.patch)用于复现实验；合成数据尚不代表移动相机、真实模型或浏览器帧率，计时包含校验、JS/WASM 复制和返回分配。
- 生产构建、TypeScript strict、基线保存及独立实例控制检查通过。生产 Rust/TS 渲染代码与上一提交一致；本项改进测量覆盖，不改变画面、接口或资源生命周期。复现命令见[测试说明](docs/verification.md#独立排序基准)。
- 阶段划分参考 [RoofGS §III-C](https://arxiv.org/html/2608.15785v1#S3.SS3)（2026-08-16）；实现对照 [UnityGaussianSplatting 2.0.0](https://github.com/aras-p/UnityGaussianSplatting/releases/tag/v2.0.0)（2026-11-02）使用的 [DeviceRadixSort](https://github.com/aras-p/UnityGaussianSplatting/blob/0cc0bf8bb0e9af75ff1c002592024f86057ced58/package/Shaders/Resources/DeviceRadixSort.hlsl)（Thomas Smith / GPUSorting，MIT）。它是 GPU compute 实现，本项目基准测 Rust/WASM CPU；未引入外部代码、量化键或论文跑分。

## 2026-11-20 · 紧凑索引直接填充

- 高斯视口/瓦片候选索引和排序后原始 ID 映射改为直接填充 `Uint32Array`，避免 `Uint32Array.from` 的逐项回调。保留完整 f32 深度排序、同深度顺序、源 ID、空结果和结果数组独立所有权；没有改变筛选数量、精度或绘制策略。
- Apple M5、Node 20.20.2、三轮预热与九轮 AB/BA 采样：10 万项 SH0 整幅/瓦片中位数为 20.80→17.36 / 23.30→18.80 ms，SH3 为 33.18→29.63 / 35.74→30.87 ms；50 万项对应为 115.26→93.93 / 123.90→101.43 和 188.08→171.97 / 200.47→178.01 ms。八组固定输入的 CPU 同步准备下降约 9%–19%，分别保留 68,572/342,857 项，全部准备输出逐项一致、源属性哈希不变；同实现控制的耗时差在 1.3% 内。
- [原始采样与同实现控制](docs/benchmarks/2026-11-20-index-fill.json)保留历史 PLY、光栅准备及 WASM 哈希。复现：`npx tsx tests/benchmarks/ply-view.ts 2c0ad6a 500000 9`。结果不代表排序算法提速、浏览器帧率或 GPU 收益；真实模型、连续移动视角、GC 与堆峰值尚未测量。
- 23 项相关 Node、20 项 Chromium、TypeScript strict 与生产构建通过。覆盖稀疏源 ID、重排与空结果、带偏移输入及输出隔离、整幅/瓦片像素、相机穿越、上传失败和上下文恢复。
- 排序与数据生命周期参考 [Neo 作者论文](https://jinuhwang.github.io/papers/2026-asplos-neo.pdf)（2025-11-17 预印本，ASPLOS 2026，专用排序加速器）和 [PlayCanvas 2.24.2](https://github.com/playcanvas/engine/releases/tag/v2.24.2)（2026-11-18，MIT）中的[恢复后顺序重传修复](https://github.com/playcanvas/engine/pull/10021)。本项仅优化本地索引写入，未引入其增量排序、硬件方案、外部代码或跑分。

## 2026-11-19 · 高斯光栅准备去除逐记录子视图

- 候选与排序后属性收集、投影及滤波结果拆分改为按分量复制，保留原始 ID、深度顺序和独立结果数组。10 万/50 万高斯对照中，每次准备的 f32 `subarray` 调用由 1,028,584/5,142,864 降至 8；剩余调用属于整批数据传递，不代表零分配。筛选数量、精度、滤波、裁切和绘制策略不变，全部输出与旧版逐项一致。
- 基准同时加载历史 PLY 与光栅准备模块，分别记录源码哈希，避免两边意外共用已修改的准备函数。10 万项同实现控制的视图调用数完全相等，耗时差为 0.4%–7.1%；计时与调用数探针分别运行。输入属性 SHA-256 保持不变。
- Apple M5、Node 20.20.2、三轮预热与九轮 AB/BA 采样：10 万项 SH0 整幅/瓦片中位数为 52.89→21.82 / 51.01→23.66 ms，SH3 为 60.73→33.72 / 63.86→36.80 ms；50 万项对应为 251.97→117.15 / 269.24→125.75 和 333.94→191.31 / 348.10→205.38 ms。八组固定输入的 CPU 同步准备下降约 41%–59%。[原始采样及同实现控制](docs/benchmarks/2026-11-19-raster-views.json)；复现：`npx tsx tests/benchmarks/ply-view.ts a742f2b 500000 9`。不据此推断 GPU、端到端帧率或真实模型收益，浏览器连续运动 GC 和堆峰值仍未测量。
- 25 项相关 Node、20 项 Chromium、TypeScript strict 和生产构建通过。新增带非零 byteOffset、边界外 NaN 的源数组回归，覆盖非连续 ID、空结果和数据隔离；浏览器继续核对滤波/裁切像素、0–3 阶 SH、整幅/瓦片、相机穿越、上传失败与上下文恢复。
- 紧凑数据与临时状态评估参考 [BoundedGS §3.3](https://arxiv.org/html/2610.34233v1#S3.SS3)（2026-10-25，面向训练的候选索引与存储管理），以及 [gaussian-splat-renderer 的 CPU 参考管线](https://github.com/netolcc06/gaussian-splat-renderer/blob/5abe77c81668e91391e4f351992a66d4a1820fb2/src/splat/reference_renderer.cpp#L82-L125)（2026-10-10，MIT，Vulkan/WebGPU 项目）。本项只改变本地 TS 数据复制方式，未引入外部代码、训练调度或论文跑分。

## 2026-11-18 · PLY 准备减少逐记录临时视图

- 几何拆分与可见 SH 属性收集改为按偏移直接复制分量。此前每个源高斯创建两个 `subarray` 视图、每个可见高斯再创建两个；现在这四处循环不创建子视图，结果数组仍独立持有数据。筛选数量、排序、f32 精度、SH 阶数与绘制策略保持一致。
- 10 万/50 万合成高斯分别保留 68,572/342,857 项，每次准备减少 337,144/1,685,714 个临时 f32 视图；同实现控制两边调用数相等。视图共享原存储，这些数字不是复制字节数或堆峰值。完整输出与旧版逐项一致，源属性 SHA-256 不变。
- Apple M5、Node 20.20.2、三轮预热和九轮 AB/BA 采样：10 万项 SH0 整幅/瓦片中位数为 59.36→50.13 / 63.86→54.05 ms，SH3 为 68.61→63.33 / 72.05→66.57 ms；50 万项对应为 300.53→256.52 / 321.65→275.12 和 366.81→340.20 / 379.35→352.57 ms。八组 CPU 同步准备下降约 7%–16%，不代表浏览器帧率、GPU 或真实模型收益。[原始采样与同实现控制](docs/benchmarks/2026-11-18-ply-views.json)；复现：`npx tsx tests/benchmarks/ply-view.ts 67e0d16 500000 9`。
- 16 项相关 Node、15 项 Chromium 回归、TypeScript strict 和生产构建通过。浏览器覆盖 0–3 阶 SH、整幅/瓦片像素、相机穿越、源数据隔离、上传失败、卸载和上下文恢复。其他筛选阶段仍创建临时视图，连续移动相机的浏览器 GC 与堆峰值尚未测量。
- 数据访问参考 [Radix 的按偏移读写实现](https://github.com/sparkjsdev/radix/blob/a9963abf8a333a3ff8d1580c0271274b6d909ff5/src/core/splats.ts#L155-L171)（核对 2026-11-03 版本，MIT，支持 Three.js WebGPU/WebGL2）。测量范围参考 [MatrixSplat 附录 C](https://arxiv.org/html/2611.15153v1#A3)（2026-11-11）对完整调用与内核计时的区分；其 CUDA/Tensor Core 和近似合成方案未用于本 WebGL2 路径。未引入外部实现代码或论文跑分。

## 2026-11-17 · 减少 PLY 视图准备的临时复制

- 相机或模型变化时，准备链路此前先复制整批不透明度与 DC 颜色，再生成独立的紧凑视图。现在内部只变换几何，同步筛选阶段直接读取源属性；公开相机空间转换接口仍返回独立副本，准备结果与源数据、其他视图互不共享，非法的已剔除属性仍被拒绝。
- 10 万高斯、SH0/SH3、整幅/瓦片四组对照均保留 68,572 项，全部输出逐项一致、输入不变。每次准备的直接源属性 `slice` 分配由 1,600,000 字节降至 0；同实现控制组两边均为 1,600,000 字节。Apple M5、Node 20.20.2 上三轮预热、九轮 AB/BA 交替采样，中位耗时分别为 57.17→57.02、59.91→59.44、68.63→68.40、71.22→71.11 ms，差异不到 1%，不宣称稳定提速或帧率收益。[完整采样与校验信息](docs/benchmarks/2026-11-17-ply-view.json)；复现：`npx tsx tests/benchmarks/ply-view.ts 5af6bbc 100000 9`。
- 16 项相关 Node、15 项 Chromium 回归、TypeScript strict 和生产构建通过；浏览器检查整幅/瓦片像素、相机穿越、静止视图复用、上传失败和上下文恢复。统计仅覆盖直接源属性副本，不等于浏览器堆峰值；几何、可见属性与 SH 子集仍有分配和 JS/WASM 复制，未改变数量、精度或绘制策略。
- 测量边界参考 [Gaussian Splatting for Real-Time Scene Reconstruction](https://arxiv.org/html/2610.17513v1#S2.SS7)（2026-10-13）对准备、更新和光栅耗时的区分；同类项目对照 [Gaussian-Splat-Lite v1.9.0](https://github.com/WilliamLiu-1997/Gaussian-Splat-Lite/releases/tag/v1.9.0)（2026-11-16，Apache-2.0）及其[分层驻留选择](https://github.com/WilliamLiu-1997/Gaussian-Splat-Lite/blob/03914d2da079360d03293bcc4e1819a797b523af/src/loaders/stream/chunk-stream/LodTreeScheduler.js)。这里只优化本地同步准备的所有权边界，未引入该项目的流式格式、LoD 或外部代码。

## 2026-11-16 · 裁切不再受世界单位影响

- 半空间条件方差的保护下限由固定 `1e-8` 改为沿平面法线边际方差的 `1e-8` 倍。此前同比缩小中心、相机距离和平面偏移、按平方缩小协方差后，投影不变却会改变裁切透明度；现在下限随世界单位变化，零滤波和屏幕滤波路径都保持同一投影结果。
- 六档比例（`2^-40` 至 `2^40`）、三种平面和三档滤波，在整幅/瓦片路径共形成 108 组 32×32 图像对照：修复前 44 组发生变化，最大 RGBA 差为 102/255；修复后全部逐字节一致、WebGL 错误为零。独立深度边际的解析保留比例为 `Φ(-0.5)`，中心 alpha 在微小尺度下由错误的 102 恢复为 63（8-bit、未滤波）。
- 95 项 Rust、14 项相关 Node、8 项 Chromium 回归、TypeScript strict、原生/WASM Clippy 和生产构建通过。复现：`npx tsx --test tests/gaussian-clip-scale.test.ts`；`npx playwright test tests/browser/gaussian-clip-scale.spec.ts`，报告为 `test-results/**/clip-scale.json`。相对下限仍使完全退化的 CDF 保持有限过渡宽度；非二进制缩放的 f32 量化、高条件数相消和真实模型画质仍待验证，未测性能收益。
- 条件分布与尺度关系参考 [XClipGS v2 第 3.2 节](https://arxiv.org/html/2608.07760v2#S3.SS2)（2026-10-01）。数值边界检查同时参考 [Spark 2.4.0](https://github.com/sparkjsdev/spark/releases/tag/v2.4.0)（2026-10-20）及[协方差方向计算修复](https://github.com/sparkjsdev/spark/pull/486)（MIT）；本项独立修正条件方差下限，未采用其特征向量代码或论文跑分。

## 2026-11-15 · 高斯裁切边缘与屏幕滤波一致

- 修复同时开启屏幕滤波和半空间裁切时，轮廓已变宽、裁切 CDF 却仍使用原始协方差的问题。Rust 新增带滤波方差的系数接口，准备链路统一使用滤波后的屏幕协方差计算条件分布；保留旧接口和零滤波结果，拒绝非法滤波及输出溢出。
- 以“先裁切密度、再做高斯卷积”的独立数值积分作参考：三种平面方向、三档滤波方差（0.25、1、4）的 32×32 图像，修复前 RGBA 最大误差为 57/255；修复后整幅与瓦片共 18 幅图像逐字节一致，WebGL 错误为零。另有 225 个连续位置采样，alpha 误差均小于 `3e-6`。这些是合成场景正确性结果，不代表真实模型 PSNR 或帧率收益。
- 94 项 Rust、15 项相关 Node、9 项 Chromium 回归、TypeScript strict、原生与 WASM Clippy、生产构建通过。复现：`npx tsx --test tests/gaussian-filtered-clip.test.ts`；`npx playwright test tests/browser/gaussian-filtered-clip.spec.ts`，像素报告写入 `test-results/**/filtered-clip.json`。局部仿射 EWA 近似及条件方差 `1e-8` 下限仍保留；首页仍是 Mesh 对照，真实模型、多高斯重叠和跨相机平面的误差待验证。
- 参考 [XClipGS v2](https://arxiv.org/abs/2608.07760v2)（2026-10-01）的条件 CDF，以及 [gsplat 屏幕滤波实现](https://github.com/nerfstudio-project/gsplat/blob/4561ac47389150e81a980ea05743d816077dff88/gsplat/cuda/include/Utils.cuh#L455-L463)（2026-07-09，Apache-2.0）与[抗锯齿参数说明](https://docs.gsplat.studio/main/apis/rasterization.html)。这里独立扩展联合高斯模型，未引入外部 CUDA 代码或论文实验数据；文档同时明确平面正比例缩放才保持同一保留侧。

## 2026-11-14 · 离屏高斯不再中断裁切视图

- 半空间裁切系数只为视口筛选后的高斯计算，并直接按最终绘制顺序输出。此前，已离屏的有限坐标仍参与系数求值：回归场景中两点的 x 为 ±1e35，开启裁切就因系数超过 f32 范围而拒绝整帧；现在正常保留源 ID `[3, 1]` 的两点，全部离屏时返回空视图。
- 非法源几何仍整批拒绝，空视图仍校验裁切平面；可见点的系数溢出仍报错。32×32 场景在三组平面下，整幅和瓦片路径均与只含可见点的参考图逐字节一致；关闭裁切会改变像素，确认裁切实际生效。上下文恢复、空帧、重新上传和释放均通过回归。
- 10 项 Node、6 项 Chromium、TypeScript strict 和生产构建通过。复现：`npx tsx --test tests/gaussian-clip-culling.test.ts`；`npx playwright test tests/browser/gaussian-clip-culling.spec.ts`。本项只修正准备阶段的求值范围，未测速度或内存峰值；高斯入口尚未接入首页 Mesh 对照，跨相机平面的投影误差仍待评估。
- 系数模型参考 [XClipGS v2](https://arxiv.org/abs/2608.07760v2)（2026-10-01，仿射 EWA 与条件 CDF）；可见性阶段对照 [gsplat 的视口边界筛选](https://github.com/nerfstudio-project/gsplat/blob/9c68e4ccd49825baa50c8b6c7a03cd98ecff1c48/gsplat/cuda/csrc/ProjectionEWA3DGSFused.cu#L195-L204)（Apache-2.0）。未引入外部代码或论文实验数据。

## 2026-11-13 · 零阶球谐颜色允许在高斯中心求值

- 独立 PLY 颜色接口此前在相机与任一高斯中心重合时拒绝整批求值。零阶现在直接使用 DC 系数：测试中，相机分别位于两个高斯中心和坐标原点时，两组 RGB 都与解码颜色逐项一致。负值仍截为零，大于 1 的线性颜色保留。一至三阶依赖观察方向，重合时仍报错。
- 验证：2 项 Rust、11 项 PLY 集成测试、11 项 Chromium 渲染测试通过，覆盖整幅与瓦片绘制、相机穿过中心以及高阶颜色的像素对照。TypeScript strict、Clippy 和生产构建通过。可用 `npx tsx --test tests/gaussian-ply.test.ts` 复现；本项未测量帧率。
- 参考：[AESplat 对零阶与高阶外观的区分](https://arxiv.org/abs/2609.36693)（2026-09），[gsplat 按阶数计算观察方向的 CUDA 实现](https://github.com/nerfstudio-project/gsplat/blob/fd6ccddc0500e7f4d860aa8420e63d60d639e384/gsplat/cuda/csrc/SphericalHarmonicsCUDA.cu#L58-L68)（Apache-2.0）。

## 2026-11-12 · 可见高斯筛选先于 SH 求值

- PLY 视图先完成几何筛选，再按源 ID 收集模型空间中心与 SH 系数，由 Rust/WASM 求保留项的颜色。此前相机恰好位于某个高斯中心时，即使该点应被剔除，也会因方向归一化失败中断整帧；现在其余可见点继续绘制。独立 SH 求值接口仍拒绝零方向，没有为高阶 SH 虚设观察方向。
- 0–3 阶 PLY 各覆盖整幅和瓦片路径，相机经过两个高斯中心、移到模型前方再返回，保留数量为 3 → 2 → 1 → 0 → 3。40 组视角输出与手工选取可见项的参考图 RGBA 完全一致；静止帧复用、空帧和返回视角均正常。Node 另验证非连续源 ID 的颜色对应、输入不变，以及已剔除项的非法 SH/坐标仍被拒绝。
- 16 项相关 Node、13 项 Chromium、TypeScript strict 和生产构建通过。复现：`npx playwright test tests/browser/gaussian-camera-crossing.spec.ts`。收集可见子集仍需临时数组与 JS/WASM 复制，未测端到端耗时或内存峰值，不宣称提速。
- 参考 [gsplat 的 SH 可见性掩码](https://github.com/nerfstudio-project/gsplat/blob/512d366b67073d77ca099ede742683c165dfc23b/gsplat/cuda/csrc/SphericalHarmonicsCUDA.cu#L476-L487)（Apache-2.0）及 [Neo，ASPLOS 2026，图 2 的筛选/特征阶段](https://jinuhwang.github.io/papers/2026-asplos-neo.pdf)。本项只调整阶段顺序，未引入其 CUDA 代码、专用硬件或排序算法。

## 2026-11-11 · 相机穿过高斯模型时保留有效视图

- 支持范围筛选接受有限的零深度和负深度，并在投影前剔除这些候选。此前只要一项处于相机平面或后方，就会拒绝整批数据；现在其余前方高斯继续绘制。非有限坐标、非法协方差和不透明度仍做整批校验。
- 三点 PLY 的相机路径覆盖完整可见、部分可见、全部在后方和返回原视角，保留数量为 3 → 1 → 0 → 3；修复前整幅/瓦片路径均在第二视角抛错，修复后与手工选取前方点的参考图 RGBA 完全一致，空帧无残影，静止帧继续复用。复现：`npx playwright test tests/browser/gaussian-camera-crossing.spec.ts`。
- 验证：3 项 Rust 深度支持测试、18 项 Node、6 项 Chromium、TypeScript strict、双目标 Clippy 和生产构建通过；4,097 项差分加入混合正负与零深度。没有测量速度收益。中心在后方但支持范围伸入前方的高斯仍被剔除，尚未实现跨相机平面的精确投影；相机恰好与中心重合时的 SH 求值仍会拒绝，待单独处理。
- 参考 [gsplat 投影前的深度剔除](https://github.com/nerfstudio-project/gsplat/blob/512d366b67073d77ca099ede742683c165dfc23b/gsplat/cuda/csrc/ProjectionEWA3DGSFused.cu#L97-L105)（Apache-2.0）。近期相关研究 [Gaussian Point Splatting，SIGGRAPH 2026](https://www.momentsingraphics.de/Siggraph2026.html)采用随机点与层级剔除；本项只修正当前 EWA 路径的输入与可见性边界，未移植外部代码或改变排序算法。

## 2026-11-10 · 修复高斯剔除后的串色

- `prepareGaussianRaster` 按源高斯 ID 读取 RGB。此前，不透明度或深度筛选移除前面的高斯后，后续高斯的位置和排序正确，却可能取到已剔除项的颜色。瓦片仍使用紧凑的局部索引。
- 32×32 的五点场景中，三点分别因透明、超出远平面和离屏被剔除，留下远蓝、近绿两点。以只含蓝绿两点的同视角图像为参考，修复前整幅和瓦片绘制各有 567 个 RGBA 通道值不同，修复后两者均为 0。复现：`npx playwright test tests/browser/gaussian-color-culling.spec.ts`。
- 15 项 Node、4 项 Chromium、类型检查和生产构建通过。本例验证颜色归属与透明合成，未测帧率或真实模型画质。索引约定可对照 [gsplat 的紧凑 RGB/SH 读取](https://github.com/nerfstudio-project/gsplat/blob/v1.5.3/gsplat/rendering.py#L470-L505)和[项目论文](https://arxiv.org/abs/2409.06765)。

## 2026-11-09 · PLY 解码工作区复用

- `GaussianPlyRenderer` 现在持有可复用的 `GaussianPlyDecoder`。替换模型时复用行、尺度和旋转工作区，避免每次加载都重新申请最多 65,536 项的临时缓冲；`resourceStats()` 单独报告 scratch 容量，`clear()` / `dispose()` 后归零。一次性 `parseGaussianSplatPly()` 的行为保持不变。
- 65,537 项与 1 项输入交替解码时，scratch 容量保持在 `(14 + 7 × 65,536) × 4 = 1,835,064` 字节；输出字段和协方差边界保持一致。浏览器上下文恢复及清空模型后 scratch 归零。
- 验证：128 项 Node、7 项 PLY Chromium、TypeScript strict 和生产构建通过；未宣称端到端加载速度或 JS 堆峰值收益，输出数组仍按模型重新分配。复现 Node 用例：`npx tsx --test tests/gaussian-ply.test.ts`。
- 设计参考 [Gaussian-Splat-Lite](https://github.com/WilliamLiu-1997/Gaussian-Splat-Lite)（Apache-2.0，2026-11-06 的 streaming/LOD 更新）对大场景分阶段资源管理的公开实现；本项只采用可复用工作区边界，未引入其代码、格式或 WebGPU 实现。

## 2026-11-08 · PLY 内存基准修正

- 移除计时脚本写死的基线内存公式。此前以 `c45437d` 和自身比较，10 万项仍报告 2,800,000 → 1,835,008 字节；现在内存探针直接观测协方差调用参数，同版本两边均为 1,835,008 字节。每个样本使用独立进程和全新 WASM，并记录解析器与 WASM 摘要，避免共享实例已增长的容量污染结果。
- 以分块前的直接版本 `38493d8` 对照，50 万项 SH0/SH3 各三轮：WASM 容量均为 27,262,976 → 4,718,592 字节，协方差调用由 1 次变为 8 次；五组输出 SHA-256 一致，保留输入/输出并 GC 后，两版 ArrayBuffer 字节相同。释放后 WASM 容量不缩小；这些是阶段快照与线性内存容量，不是 JS 堆峰值、有效分配量或显存。完整记录见[内存与计时报告](docs/benchmarks/2026-11-08-ply-memory.json)。
- 无探针的九轮计时中，50 万项 SH0 为 48.07 → 47.44 ms，SH3 为 109.28 → 105.64 ms，不据此宣称显著提速。11-07 对照的 `0858abf` 包含行缓存与分块两项改动，不能把其数倍差距单独归因于分块；历史原始样本保留。
- 新增空输入、整块/尾块、实际参数缓冲、独立实例、同版本调用与摘要对照。127 项 Node、7 项 PLY Chromium、TypeScript strict 和生产构建通过。复现：`npx tsx tests/benchmarks/ply-memory.ts 38493d8 500000 3`；计时仍用 `ply-decode.ts`，探针不计入耗时。浏览器堆峰值、GC 次数与真实模型尚未测量，渲染实现未变。
- 参考 [web-splat PLY 增量读取](https://github.com/KeKsBoTer/web-splat/blob/7dbdc6d609e1ec4e28569c560a86769b4d08ccd3/src/io/ply.rs)（2026-10-23，Apache-2.0）与 [BoundedGS](https://arxiv.org/html/2610.34233v1)（2026-10-25，训练临时工作集的分阶段统计）；本项没有采用其训练算法或代码。Node 字段口径见[官方内存文档](https://nodejs.org/docs/latest-v20.x/api/process.html#processmemoryusage)，`arrayBuffers` 已包含在 `external` 中，不能相加。

## 2026-11-07 · PLY 协方差分块解码

- 解码训练 PLY 时将尺度/旋转参数按 65,536 个高斯分块交给 WASM，协方差直接写入最终数组；此前临时参数随模型数量线性增长。500,000 个高斯的参数临时上界由 14,000,000 降为 1,835,008 字节，100,000 个由 2,800,000 降为 1,835,008 字节；文件格式、源属性和协方差输出保持不变。
- Apple M5、Node 20.20.2 下与 `0858abf` 交替运行：100,000 项 SH0/SH3 解码中位数分别为 38.42/53.19 ms 与 9.67/22.28 ms；500,000 项为 198.16/269.08 ms 与 47.24/106.92 ms。四组输出逐字节相同；计时包含同步解码、输出分配和分块 WASM 协方差，不含 I/O、初始化、视图准备或 GPU。
- 验证：12 项 PLY Node、乱序非对齐字段、跨 65,536 边界和末项非法旋转的全局错误索引、TypeScript strict 通过；样本见 [分块基准](docs/benchmarks/2026-11-07-ply-covariance-chunks.json)，复现 `npx tsx tests/benchmarks/ply-decode.ts 0858abf 500000 5`。实际 JS/WASM 堆峰值与 GC 尚未测量。
- 研究参考：[web-splat 的 PLY 分块读取](https://github.com/KeKsBoTer/web-splat/blob/7dbdc6d609e1ec4e28569c560a86769b4d08ccd3/src/io/ply.rs)、[Niantic SPZ 的压缩与 smallest-three 四元数](https://github.com/nianticlabs/spz)、[StreamSplat 的有界缓存](https://arxiv.org/abs/2608.01659)。本项只采用分块工作集边界，未引入外部代码、压缩格式或训练算法。

## 2026-11-06 · PLY 解码减少临时分配

- 解码循环复用 14 个 f32 的行缓存，直接写入输出数组，移除每个顶点的 `map`、六组临时数组和读取闭包。保持字段按名称定位、非对齐读取、0–3 阶 SH 排列、非法值拒绝和 Rust 协方差计算。
- Apple M5、Node 20.20.2 下，与 `0858abf` 交替运行九轮：10 万项 SH0/SH3 的解码中位数分别由 41.86/55.38 ms 降为 10.75/22.10 ms；50 万项由 201.69/272.74 ms 降为 47.71/106.63 ms。五组输出数组逐字节相同，输入保持；[原始样本与环境](docs/benchmarks/2026-11-06-ply-decode.json)包含修改前的同实现对照。
- 验证：11 项 PLY Node、7 项 PLY Chromium、TypeScript strict 和生产构建通过。新增乱序/非对齐、空输入、跨行、全部已消费字段 NaN/Infinity 拒绝及修复后重试检查；浏览器覆盖 SH 像素、缓存、上下文恢复与卸载。复现：`npx tsx tests/benchmarks/ply-decode.ts 0858abf 100000 9`。
- 范围：计时包含同步解码、输出分配及 WASM 协方差，不含下载、WASM 初始化、相机准备或 GPU；不是浏览器帧率结果。文件仍整批解码，未测量 GC 次数或峰值内存。近期参考：[web-splat 的 PLY 分块读取](https://github.com/KeKsBoTer/web-splat/blob/7dbdc6d609e1ec4e28569c560a86769b4d08ccd3/src/io/ply.rs)（Apache-2.0，2026-10-23）、[BoundedGS](https://arxiv.org/abs/2610.34233)（2026-10-25，训练阶段的临时工作集研究）；本项未采用流式加载或论文训练算法，未引入外部代码与模型。

## 2026-11-05 · 高斯光栅丢弃状态隔离

- 高斯全屏与瓦片绘制现在临时关闭 WebGL2 `RASTERIZER_DISCARD`，正常返回或抛错后恢复调用方开关。此前该状态会在光栅阶段直接丢弃高斯图元，结果可能为空；现在与深度、剔除和样本覆盖状态一样由绘制器独立管理。
- 扩展全屏/瓦片浏览器回归：调用方预先启用 `RASTERIZER_DISCARD` 时，输出与正常基线逐字节一致；混合方程、光栅开关和异常重试后的状态均保持，覆盖两条用例。
- 验证：`npm run typecheck`、47 项高斯 Chromium 回归通过；完整 CI 保持 92 项 Rust、122 项 Node、137 项 Chromium 全部通过。未测量性能收益或真实模型画质，测试清屏时显式绕开丢弃状态以隔离光栅 pass。
- 依据 [WebGL 2.0 规范](https://registry.khronos.org/webgl/specs/latest/2.0/) 的 `RASTERIZER_DISCARD` 语义，参考 [Spark 2.4.0 的资源与光栅状态修复](https://github.com/sparkjsdev/spark/releases/tag/v2.4.0)。[TileGS](https://arxiv.org/abs/2609.03613) 仅作为保持基线合成结果的研究参考，未采用其 CUDA 算法、代码或模型。

## 2026-11-04 · 高斯多重采样合成

- 高斯绘制期间关闭 alpha-to-coverage 和 sample coverage，正常返回或抛错后恢复原开关，覆盖比例与反转参数保持不变。此前前序 pass 遗留的样本掩码会再次削弱预乘 alpha，导致变淡或空白；现在全屏与瓦片路径都按准备后的透明度合成。
- 32×32、4× MSAA 的重叠红绿高斯回归中，中心 RGBA 从错误的 `[32, 64, 0, 96]` 或全零恢复为 `[64, 128, 0, 192]`；相对同目标基线的 1,573–1,695 个通道差异归零。八组覆盖状态在上下文恢复前后均逐字节一致，提交后异常可恢复状态并重试，framebuffer 绑定和上传资源快照保持。
- 验证：47 项高斯 Chromium 回归通过，包含新增的两项多重采样用例；复现与 JSON 报告见 `tests/browser/gaussian-msaa.spec.ts`；TypeScript strict、原生/wasm32 Clippy 和生产构建通过。未测量性能收益或真实模型画质，MSAA 边缘采样仍由浏览器决定；调用方不能再通过这两项覆盖状态调整高斯透明度，区域裁剪仍支持 scissor 与模板。
- 依据 [WebGL 光栅状态](https://registry.khronos.org/webgl/specs/latest/1.0/#5.14.3)，相关透明 pass 配置可参照 [Spark 2.4.0](https://github.com/sparkjsdev/spark/blob/v2.4.0/src/SparkRenderer.ts)。[TileGS](https://arxiv.org/abs/2609.03613) 的优化保留合成基线，后续瓦片重组仍需这种数值对照；当前未采用其 CUDA 算法或性能结论，未引入外部代码或模型。

## 2026-11-02 · 高斯大范围绘制修复

- 高斯代理矩形在顶点阶段先与视口求交，再生成裁剪坐标；端点按半尺度计算，避免有限 f32 中心和范围相加时溢出。此前超大矩形直接进入 GPU 裁剪，会丢失部分或全部覆盖；现在裁剪坐标保持在视口内，片元仍使用原始中心、二次型和 CDF 系数，不增加上传字段或缓冲。
- 32×32 回归中，宽代理矩形的可见像素从 275 恢复为 543；正负大中心的宽高斯各从 512 恢复为 1,024；最大范围的三组输入由完全空白恢复正确覆盖。新增 32×32、1×1 两种视口，各覆盖 10 组输入，包括 Rust 准备与打包产生的宽高斯、单轴极大范围、细条和离屏矩形；alpha 字节误差均为零，全屏、瓦片和上下文恢复逐字节一致。
- 验证：10 项相关 Node、45 项高斯 Chromium、strict、原生/wasm32 Clippy 和生产构建通过。输入与恢复前后资源快照保持；复现：`tests/browser/gaussian-proxy.spec.ts`，JSON 保存像素误差、覆盖数量及恢复检查。
- 范围：修复屏幕代理几何的光栅覆盖，不改变三维投影近似或高斯方程，也不保证任意极端片元输入的精确结果；未测量帧率或真实模型画质，首页仍为 Mesh 对照。代理边界与片元求值的区分可参考 [Radix 渲染管线](https://sparkjs.dev/radix/docs/pipeline.html)，算法背景见 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/)。未引入外部代码或模型。

## 2026-11-01 · PLY 视图复用

- 新增 `GaussianPlyRenderer`，持有解码后的 PLY，按模型、相机、投影、滤波、裁切和瓦片参数的实际数值更新视图。此前连续绘制需由调用方管理准备和上传；现在参数不变时复用 GPU 数据，跳过重复的 SH 求值、变换、投影、排序、分箱和上传，原地修改参数也能识别。
- 64 帧静止视图对照中，全屏路径的缓冲写入由每帧重算的 64 次降为 1 次，瓦片路径由 128 次降为 2 次；所有 RGBA 通道一致。18 类参数变更均触发重新准备，随后静止帧不再上传；单独切换已准备的 CDF 裁切只改变绘制开关。
- 无效 PLY 或参数保留原视图；上传失败后使缓存失效，防止恢复到新数据后误用旧相机键。支持上下文丢失期间换模型或卸载，正常恢复不重复准备；源属性与上传副本分别统计，`clear()` / `dispose()` 释放两者。验证：27 项相关 Node、15 项 Chromium、strict、原生/wasm32 Clippy 和生产构建通过。复现见 `tests/browser/gaussian-ply-renderer.spec.ts`、`tests/browser/gaussian-ply-recovery.spec.ts` 及 JSON 报告。
- 范围：同步、单模型、单视图缓存，任何准备参数变化仍全量重算；主页面尚未接入，不提供移动视角、真实模型或帧率收益结论。相关参考：[Spark 2.4.0](https://github.com/sparkjsdev/spark/releases/tag/v2.4.0) 的冗余排序处理、[Neo](https://jinuhwang.github.io/papers/2026-asplos-neo.pdf) 的排序复用研究；本项仅复用完全不变的输入，未采用其增量排序算法、硬件实现、代码或模型。

## 2026-11-01 · 高斯片元二次型稳定性

- 上传时以 Number 计算 Cholesky 因子，片元改用两个分量的平方和求值，实例属性以 `flat` 传递。此前直接展开二次型会在大交叉项下溢出、在细长方向上相消，产生错误透明度；现在避免这两类计算路径，记录仍为 60 字节，不增加常驻数组或 VBO。
- 六组 32×32 数值参考回归中，大系数正负交叉项的绘制像素由 543、544 个恢复为正确的 1 个；细长对角与镜像输入各 8 个明显误差像素归零。修复后六组 alpha 字节误差均为零，全屏、瓦片和上下文恢复结果一致。复现：`tests/browser/gaussian-quadratic.spec.ts`，报告附像素误差、可见数量与资源检查。
- 默认 `GaussianUploadBuffers` 仍上传原始逆协方差，绘制器内部选用 `cholesky`；`snapshot().conicEncoding` 标明偏移 4–6 的解释方式。输入与打包格式保持，外部直接读取绘制器 VBO 时须遵循该编码。验证：13 项相关 Node、41 项高斯 Chromium、strict、原生/wasm32 Clippy 和生产构建通过。
- 限制：因子及片元乘加仍为 f32，不保证任意病态矩阵、超大屏幕坐标或阈值邻域的精确结果；未测量帧率或真实模型画质收益，主页面尚未接入高斯 pass。相关问题见 [Spark 2.4.0 细长高斯精度修复](https://github.com/sparkjsdev/spark/releases/tag/v2.4.0)，渲染背景见 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/)。未引入外部代码或模型。

## 2026-11-01 · 高斯瓦片裁剪一致性

- `drawTiles()` 现将每个瓦片与调用方已启用的 scissor 区域取交集，与 `draw()` 保持相同的外部裁剪语义。此前瓦片路径覆盖外部裁剪框，会写入区域外像素；现在跳过空交集，关闭 scissor 时仍绘制全部瓦片。
- 35×27 的默认画布及离屏 framebuffer 回归覆盖局部裁剪、负坐标、边缘瓦片、零宽高、边界相切和屏外区域。修复前八组受限区域产生 2,031–2,792 个通道差异、679–935 个区域外像素改动；修复后均为零，与普通绘制逐字节一致。空区域由 6 次提交降为零；返回值只统计实际提交的引用，未测量帧耗时收益。
- 验证：6 项上传 Node、12 项 Chromium、strict、原生/wasm32 Clippy 和生产构建通过。提交后注入异常仍恢复裁剪开关、裁剪框和 viewport，保留目标绑定，重试像素一致，资源数量保持；复现见 `tests/browser/gaussian-scissor.spec.ts` 及其 JSON 报告。
- 范围：裁剪坐标使用目标 framebuffer 像素，仍需调用方配置 framebuffer、模板及颜色写入状态；主页面尚未接入高斯 pass。语义依据 [WebGL 视图与裁剪](https://registry.khronos.org/webgl/specs/latest/1.0/#5.14.4)，瓦片光栅化背景见 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/)；未引入外部代码或模型。

## 2026-10-31 · 三角形共享边拾取

- 射线求交改为沿主方向投影后检查有向边符号，再计算重心坐标。相邻三角形共用相同的顶点投影和边运算，避免分别计算 `u + v` 时舍入到边界外；射线变换按批次复用，不添加扩大三角形的容差。
- 固定种子的 4,096 组共面相邻三角形中，射线穿过精确共享边中点，双侧漏判由 158 次降为零。另覆盖轴置换、镜像、循环绕序、极端尺度、背面剔除和参数裁剪；浏览器逐对象/实例化两种路径均修复“接缝可见但拾取为空”，查询前后 GPU 资源不变。
- 验证：7 项相关 Rust、5 项 Node、4 项 Chromium、strict、原生/wasm32 Clippy 和生产构建通过。复现见 `tests/ray-triangle.test.ts`、`tests/browser/ray-triangle.spec.ts`；浏览器 JSON 保存中心像素、交点与资源快照。
- 范围：改动适用于 Mesh 三角形查询，不是高斯拾取，也不包含 BVH；f64 仍有舍入误差，尚未保证任意近退化、近共面输入的精确判定或所有共享边的 watertight 性质，未测量速度收益。方法参考 [Watertight Ray/Triangle Intersection](https://jcgt.org/published/0002/01/05/)，近期相关进展见 [Spark 2.4.0](https://github.com/sparkjsdev/spark/releases/tag/v2.4.0) 的射线精度修复；未引入外部代码。

## 2026-10-31 · GPU 查询归属校验

- 计时开始和结束时核对 `CURRENT_QUERY`。此前查询重叠会产生 `INVALID_OPERATION` 并误结束外部查询，已被提前结束的区间也会进入待读队列；现在被占用时跳过，本次查询被结束或替换时丢弃区间、删除自身句柄，`end()`、`dispose()` 和 disjoint 清理均保留外部查询。
- JSON 新增 `gpuDiagnostics.queryConflicts`，跨轮累计占用或区间中断次数。逐对象与实例化对照均验证每四帧冲突一次时保留 72/96 个样本、记录 24 次冲突，GPU 中位数为 null，另一侧仍有完整 96 个样本；后续无冲突采样可恢复。
- 验证：14 项计时器 Node、19 项相关 Chromium、strict、原生/wasm32 Clippy 和生产构建通过。复现见 `tests/gpu-timer.test.ts`、`tests/browser/gpu-query-ownership.spec.ts` 与 `tests/browser/gpu-sampling.spec.ts`；查询归属回归修复前出现错误码 1282，修复后为零。
- 范围：浏览器未提供计时扩展时，归属回归使用原生遮挡查询验证同一查询机制，报告采样测试使用模拟时长，不代表 GPU 性能。边界检查无法识别同一查询句柄被结束后又重新启用的情况。参考 [WebGL 计时扩展](https://registry.khronos.org/webgl/extensions/EXT_disjoint_timer_query_webgl2/) 与 [Three.js 查询池接口](https://threejs.org/docs/pages/WebGLTimestampQueryPool.html)，未引入外部代码。

## 2026-10-31 · 高斯缓冲引用释放

- 修复主动卸载或扩容失败后，绘制器 VAO 仍引用已删除 VBO 的问题。此前快照虽已归零，7 个顶点属性仍持有旧缓冲；现在 `update()` / `clear()` 临时绑定所属 VAO，使删除同步断开属性引用，正常或异常返回均恢复调用方绑定，保留原 program/VAO 供重用。
- 验证：两种路径各重复三次，旧引用从每次 7 个降至零；调用方 VAO、顶点和索引绑定保持，重新上传及上下文恢复后的全屏/瓦片像素差异均为零。6 项相关 Node、13 项相关 Chromium、strict、原生/wasm32 Clippy 与生产构建通过；复现见 `tests/browser/gaussian-buffer-references.spec.ts`。
- 范围：清理绘制器自身引用；直接使用底层上传对象或把快照句柄绑定到外部 VAO 时，由调用方管理这些引用。未测量驱动显存或性能收益。参考 [WebGL 2 对象语义](https://registry.khronos.org/webgl/specs/latest/2.0/) 与 [SparkRenderer 资源释放](https://sparkjs.dev/docs/spark-renderer/#dispose)，未引入外部代码。

## 2026-10-31 · 高斯逆协方差舍入校验

- `packGaussianRasterUpload()` 现检查逆协方差在 f32 舍入后仍为正定。此前两个合法协方差会产生行列式为 `-11751291` 和 `0` 的上传记录，直到上传层才被拒绝；现在打包阶段整批报错并给出记录索引，不返回无效缓冲。
- 验证：覆盖两个退化案例、正负交叉项及 `2^-80`/`2^80` 缩放；正常输入仍接受次正规逆矩阵和极端非均匀尺度。113 项 Node、7 项相关 Chromium、strict、原生/wasm32 Clippy 和生产构建通过。浏览器确认拒绝后原有资源与像素不变，后续有效更新的全屏/瓦片图像一致，上下文恢复后差异为零；复现见 `tests/gaussian-conic.test.ts` 与 `tests/browser/gaussian-conic.spec.ts`。
- 范围：不自动增加滤波或修改高斯形状，也不保证片元求值在所有极端尺度下稳定；未测量性能或画质收益。参考 [`gsplat` 逆协方差与数值稳定参数](https://docs.gsplat.studio/main/apis/utils.html)；相关研究 [HTGS](https://arxiv.org/abs/2410.08129) 使用免求逆求值，本项未采用其算法或代码。

## 2026-10-31 · 高斯瓦片引用校验

- 打包与上传入口共用瓦片校验，拒绝同一瓦片内重复的局部 ID，与 Rust 排序接口保持一致；跨瓦片复用、空瓦片和原有合成顺序不受影响。此前重复引用会让同一高斯多次混合，错误数据还会在上下文恢复后重传。
- 无效更新在替换 CPU 副本或调用 WebGL 前失败，保留已有句柄、容量和画面；上下文丢失期间也保留上一次有效数据。32×32 回归中，修复前中心 alpha 从 128 变为 192，出现 276 个不同通道；修复后拒绝更新及恢复后的图像均与基线逐字节一致。
- 验证：111 项 Node、8 项相关 Chromium、strict、原生/wasm32 Clippy 和生产构建通过。Node 覆盖相邻/间隔重复、后续瓦片重复、跨瓦片复用及 Rust 差分；浏览器报告记录像素、上传调用数和资源快照，复现见 `tests/browser/gaussian-tile-validation.spec.ts`。
- 范围：校验引用格式与唯一性，不验证几何覆盖或深度顺序，未测量性能收益。参考 [`gsplat` 瓦片交集与 alpha 合成](https://docs.gsplat.studio/main/apis/utils.html)；未引入外部代码或模型。

## 2026-10-31 · PLY 球谐颜色布局修正

- 修复原始 3DGS PLY 的高阶球谐系数错位：文件中的 `f_rest_*` 按 R、G、B 分块，解码后转为 Rust 接口使用的逐系数 RGB。此前直接复制会混淆颜色通道与基函数，影响视角相关颜色；0 阶颜色和 Rust 求值接口保持不变。
- 只识别完整的 9、24、45 个连续字段。不完整或未知系数组保留 DC 兼容行为，不再截取低阶前缀，因为不同阶数的通道跨度不同。
- 验证：1–3 阶逐项检查两个顶点的全部系数、乱序字段和输入隔离；正反 z 视角的解析 RGB 经准备、上传、全屏/瓦片绘制后逐字节对齐。32×32 回归修复前有 46–83 个通道差异，修复后为零。109 项 Node、9 项相关 Chromium、strict、原生/wasm32 Clippy 和生产构建通过；复现见 `tests/gaussian-ply-layout.test.ts` 与 `tests/browser/gaussian-ply-layout.spec.ts`。
- 范围：使用合成 PLY 验证格式与颜色，未测量真实模型的 PSNR/SSIM 或性能。布局依据 [原始 PLY 保存/加载约定](https://github.com/graphdeco-inria/gaussian-splatting/blob/182afc95b2bbe925f28de115dd8a0a594ea9826a/scene/gaussian_model.py)，背景见 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/)；未引入外部代码或模型。

## 2026-10-30 · 高斯深度与剔除隔离

- 独立高斯 pass 现关闭深度测试、深度写入和面剔除，按准备好的顺序合成；正常返回与绘制抛错后均恢复调用方开关和写掩码。此前继承 Mesh 状态会使高斯缺失，并可能覆盖目标深度。
- 32×32 真实 WebGL2 回归覆盖全屏/瓦片两条路径及七组深度、写掩码、剔除和绕序设置。修复前六组出现 1,443–1,605 个 RGBA 通道差异，其中 `LESS` 加深度写入改动 535 个深度像素；修复后颜色逐字节一致，深度探针未发现改动。提交后注入异常再重试也保持状态和深度。
- 验证：10 项相关 Chromium 回归、strict 类型检查、原生/wasm32 Clippy 和生产构建通过。复现命令为 `npm run test:e2e -- tests/browser/gaussian-depth-state.spec.ts`，JSON 保存颜色差异、深度探针和调用前后状态。
- 范围：当前记录没有目标深度，本接口是屏幕空间合成，不能据此实现 Mesh 与高斯的互相遮挡。framebuffer、模板测试、颜色写入和采样状态仍由调用方配置；未测量性能收益。参考 [WebGL 光栅状态](https://registry.khronos.org/webgl/specs/latest/1.0/#5.14.3) 与 [SparkRenderer 深度选项](https://sparkjs.dev/docs/spark-renderer/#optional-parameters)，未引入外部代码。

## 2026-10-30 · 高斯着色器失败清理

- 修复片元着色器分配或编译失败后未删除已编译顶点着色器的问题。程序创建流程现统一释放临时 shader，失败时删除已创建的 program；构造和上下文恢复共用该清理路径。
- 真实 WebGL2 回归中，连续三次失败此前留下 1、2、3 个未主动删除的 shader，回收依赖 GC；修复后每次均为零。覆盖片元分配、编译、程序分配和链接四种失败，恢复失败时拒绝绘制，下一次恢复后像素与原图逐字节一致。
- 验证：12 项相关 Chromium 测试、strict 类型检查、原生/wasm32 Clippy 与生产构建通过。复现命令为 `npm run test:e2e -- tests/browser/gaussian-program-lifecycle.spec.ts`，JSON 报告记录失败后的存活句柄和恢复前后像素差异。
- 范围：验证显式资源清理，不测量驱动内部内存或实际故障发生率；恢复失败时保留上传数据，供后续恢复使用。参考 [WebGL shader/program 生命周期](https://registry.khronos.org/webgl/specs/latest/1.0/#5.14.9) 与 [SparkRenderer 资源释放](https://sparkjs.dev/docs/spark-renderer/#dispose)，未引入外部代码。

## 2026-10-30 · 高斯混合方程隔离

- 修复高斯绘制继承前序 RGB/alpha 混合方程的问题：此前只设置混合因子，减法或 MIN/MAX 状态会改变颜色与透明度。全屏和瓦片路径现显式使用 `FUNC_ADD`，正常返回和异常退出均恢复调用方的独立方程。
- 32×32 重叠红绿高斯回归覆盖五组混合方程；修复前两条路径各有 535–1,605 个 RGBA 通道偏离标准合成，修复后全部逐字节一致。中心颜色另与解析预乘值对照，注入绘制异常后状态恢复且重试结果一致。
- 验证：8 项相关 Chromium 测试、strict 类型检查、原生/wasm32 Clippy 和生产构建通过。复现命令为 `npm run test:e2e -- tests/browser/gaussian-blending.spec.ts`，报告保存在 `test-results/**/gaussian-blending.json`。
- 范围：本项修复混合状态，深度、剔除和目标 framebuffer 仍由调用方配置，未测量性能收益。参考 [WebGL 混合方程规范](https://registry.khronos.org/webgl/specs/latest/1.0/#5.14.3) 与 [SparkRenderer 预乘颜色累积接口](https://sparkjs.dev/docs/spark-renderer/)，未引入外部代码。

## 2026-10-30 · 高斯上传资源快照

- 新增 `GaussianUploadBuffers.resourceStats()` 与 `GaussianRasterRenderer.resourceStats()`：分别报告交错记录、原始 ID、瓦片引用副本的 CPU 字节数，以及当前可用 VBO 容量。此前 `snapshot()` 只在资源就绪时提供句柄和容量，无法区分恢复所需的 CPU 副本与可用 GPU 缓冲。
- 上下文丢失、静默分配失败、主动卸载和释放后 GPU 数值归零；丢失期间保留 CPU 副本，恢复后按最新数据重传。缩减上传仍可保留既有 VBO 容量，瓦片移除后其容量归零。
- 验证：模拟 WebGL 覆盖更新、失败、恢复、卸载与重载的精确字节数；真实 WebGL2 覆盖容量复用、上下文丢失/恢复和绘制器重载。完整测试 297 项通过（90 Rust、105 Node、102 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：快照不包含 PLY 原文、program、VAO、JavaScript/驱动开销或实际显存，不能用于推断 GPU 时间或性能。参考 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/) 与 [`gsplat` rasterization](https://docs.gsplat.studio/main/apis/rasterization.html)；未使用其代码、模型、实验数据或性能结论。

## 2026-10-30 · 引擎 CPU 资源快照

- 新增 `Engine.cpuResourceStats()`：准确汇总引擎为恢复保留的顶点、索引、批次和动画 TypedArray 字节数，并返回几何体与材质条数。此前只能读取 GPU 缓冲快照，无法区分引擎自身保留的 CPU 数组。
- 构造后引擎只保存重建所需的独立副本，不再保留完整输入 `EngineScene`；上下文丢失、恢复失败和恢复成功期间 CPU 快照保持，`dispose()` 同时释放这些副本并返回零值。
- 验证：真实 WebGL2 覆盖逐对象/实例化两种路径的拓扑扩缩容、失败回滚、丢失期间编辑、重建失败/重试和释放；完整测试 297 项通过（90 Rust、105 Node、102 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：统计只涵盖 Engine 持有 TypedArray 的 `byteLength`，不包含 JS 对象/字符串、WASM 堆、浏览器 GC、调用方仍持有的输入、驱动或显存；不能据此推断加载峰值、帧率或 GPU 时间。参考 [WebGL 上下文丢失与恢复](https://registry.khronos.org/webgl/specs/latest/1.0/#5.15.2) 与 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/)；未使用其代码、模型、实验数据或性能结论。

## 2026-10-30 · 高斯视图主动卸载

- 新增 `GaussianUploadBuffers.clear()` 与 `GaussianRasterRenderer.clear()`：可在保留渲染器、上下文订阅、program 和 VAO 的前提下释放当前高斯视图的 CPU 副本与 VBO。此前只有永久 `dispose()` 能释放上传数据，视图会持续占用资源，且恢复时仍可能重传旧数据。
- 卸载后快照、瓦片布局和记录数均为空，`draw()` 明确拒绝没有上传数据的调用；WebGL 上下文恢复不再重建已卸载视图，后续 `update()` 可在同一对象上重新上传并绘制。
- 验证：模拟上下文覆盖 VBO 删除、恢复不重传和重新上传；真实 WebGL2 覆盖卸载后的拒绝绘制与重新上传前后像素一致。完整测试 297 项通过（90 Rust、105 Node、102 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：仅管理当前高斯上传记录和 VBO，保留 program、VAO 及上下文订阅；尚未连接场景级资产调度、自动卸载策略或显存测量，不代表帧率或 GPU 时间收益。参考 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/) 与 [`gsplat` rasterization](https://docs.gsplat.studio/main/apis/rasterization.html)；未使用其代码、模型、实验数据或性能结论。

## 2026-10-29 · PLY 到 Three 相机视图

- 新增 `prepareGaussianPlyForThreeCamera()`：以一次调用衔接世界相机位置反解、模型空间 SH 颜色、正 z 相机空间中心/协方差变换，以及筛选、投影、排序和分箱。此前调用方需要手工串联四个步骤，容易把世界坐标用于 SH，或遗漏将动态颜色传入准备阶段。
- 输入使用复制后的 Three.js 模型矩阵、`matrixWorldInverse` 与世界相机位置；输出为独立紧凑视图，不改写训练 PLY 源数据。非法矩阵、相机位置或光栅参数仍沿用各阶段的明确拒绝。
- 验证：Node 将单次入口与分步的 Three.js 参考逐项比较，并覆盖错误位置长度；浏览器从训练 PLY 经该入口进入上传，确认视角颜色与远近顺序。完整测试 296 项通过（90 Rust、104 Node、102 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：不自动订阅 Three.js 模型或相机变换，调用方变更后须重新准备；尚未接入首页 Mesh 场景或 GPU SH 着色，不代表真实模型加载耗时、画质或帧率。参考 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/)、[`gsplat` rasterization](https://docs.gsplat.studio/main/apis/rasterization.html) 与 [Three.js Camera.matrixWorldInverse](https://threejs.org/docs/#api/en/cameras/Camera.matrixWorldInverse)；未使用其代码、模型、实验数据或性能结论。

## 2026-10-29 · SH 模型空间相机位置

- 新增 Rust/WASM `gaussian_model_camera_position()` 与 `modelCameraPositionFromThreeWorld()`：通过模型矩阵的逆仿射变换，将世界相机位置转换为 PLY 模型空间观察点。此前调用方需自行求逆，直接传世界坐标会在模型含平移、旋转或缩放时得到错误的 SH 方向。
- 转换校验输入为有限、仿射且线性部分可逆；TypeScript 助手只接收矩阵和位置副本，不引入 Three.js 依赖。浏览器 SH 上传链路现显式使用该模型空间位置。
- 验证：Rust 覆盖旋转、非均匀缩放、平移及非法矩阵；Node 与 Three.js `Matrix4.invert()` 的位置结果比较；浏览器覆盖 SH 颜色到准备和上传。完整测试 295 项通过（90 Rust、103 Node、102 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：不自动订阅模型或相机变换，只接受仿射模型矩阵；SH 仍在 CPU/WASM 侧求值，尚未进入 GPU shader 或主页面渲染循环。参考 [Three.js Matrix4.invert](https://threejs.org/docs/#api/en/math/Matrix4.invert)、[3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/) 与 [`gsplat` SH 工具说明](https://docs.gsplat.studio/main/apis/utils)；未使用其代码、模型、实验数据或性能结论。

## 2026-10-29 · 高斯视角 SH 颜色

- `parseGaussianSplatPly()` 现识别完整连续的 1、2、3 阶 `f_rest_*` 组，并以基函数主序 RGB 三元组保留原始系数。此前只还原 DC 颜色，训练出的视角相关颜色会被忽略；不完整或未知组仍按原行为跳过。
- 新增 Rust/WASM `gaussian_sh_colors()` 与 `evaluateGaussianPlyShColors()`：使用与模型空间中心一致的相机位置求 0–3 阶实球谐，输出可直接传入准备路径的非负线性 RGB。输入长度、系数有限性、相机位置和相机与高斯中心重合均会被拒绝。
- 验证：Rust 覆盖 1 阶方向项、3 阶末项和非法批次；Node 覆盖 PLY 系数布局与模型空间求值；浏览器覆盖 SH 颜色进入准备和上传。完整测试 294 项通过（89 Rust、103 Node、102 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：SH 仍在 CPU/WASM 侧独立求值，不自动同步 Three.js 相机、不在 GPU 着色器内动态计算，也不支持 3 阶以上、色彩管理或曝光。参考 [原始 PLY 与系数布局](https://github.com/graphdeco-inria/gaussian-splatting/blob/main/scene/gaussian_model.py)、[`gsplat` SH 工具说明](https://docs.gsplat.studio/main/apis/utils) 与 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/)；未使用其代码、模型、实验数据或性能结论。

## 2026-10-29 · 高斯相机组合校验

- 新增 Rust/WASM `gaussian_compose_three_camera()`：将模型矩阵和 Three.js 负 z 视图矩阵在一次受约束调用中组合为正 z 相机矩阵。此前 TypeScript 助手连续调用通用矩阵乘法，错误矩阵可能延后到属性变换阶段才被拒绝。
- 模型、视图与组合结果现在都会校验为有限、仿射且线性部分可逆；TypeScript 助手改为委托生成的 WASM 绑定，接口仍不依赖 Three.js。
- 验证：新增 Rust 组合与拒绝路径测试；完整测试 291 项通过（87 Rust、102 Node、102 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：不自动订阅模型或相机变换，不接受投影矩阵，尚未将真实高斯资产接入主场景。参考 [Three.js Camera.matrixWorldInverse](https://threejs.org/docs/#api/en/cameras/Camera.matrixWorldInverse)、[3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/) 与 [`gsplat` rasterization](https://docs.gsplat.studio/main/apis/rasterization.html)；未使用其代码、模型、实验数据或性能结论。

## 2026-10-29 · Three.js 高斯视图组合

- 新增 `composeThreeModelToPositiveZCamera()`：将 `model.matrixWorld` 和 `camera.matrixWorldInverse` 的列主序副本组合为 `diag(1, 1, -1, 1) × view × model`。此前调用方需手工插入 z 翻转，模型变换与视图矩阵的乘法顺序容易出错。
- 助手不导入 Three.js，仍由 Rust/WASM 完成矩阵乘法和 f32 溢出校验；返回矩阵可直接交给 PLY 高斯的相机空间变换。相机或模型变动后由调用方重新组合。
- 验证：Node 将带旋转、非均匀缩放的 Three.js 模型与相机参考逐项比较，并确认模型原点转换到正 z；浏览器 PLY→准备→上传链路核对深度排序和 DC 颜色。完整测试 290 项通过（86 Rust、102 Node、102 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：不自动订阅 Three.js 变换，不接受透视矩阵进入协方差变换，尚未将真实高斯资产接入主场景。参考 [Three.js Camera.matrixWorldInverse](https://threejs.org/docs/#api/en/cameras/Camera.matrixWorldInverse) 与 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/)；未使用其代码、模型、实验数据或性能结论。

## 2026-10-29 · 高斯相机空间变换

- 新增 Rust/WASM `gaussian_transform_camera_space()` 和 TypeScript `transformGaussianPlyToCameraSpace()`：训练 PLY 的模型空间中心现可按列主序仿射矩阵转换到光栅准备所需的正 z 相机空间，协方差同步按 `R × Σ × Rᵀ` 变换。此前调用方只能自行改写中心与协方差，容易遗漏旋转或缩放。
- 变换会返回独立的中心、协方差、不透明度和颜色数组；透视矩阵、奇异线性部分、非有限中心和非正定协方差会在准备前被拒绝。Three.js 的负 z 相机视图仍需调用方显式预乘 z 翻转矩阵。
- 验证：新增中心/协方差解析变换与拒绝路径 Rust 测试；Node 覆盖 PLY 解码、属性副本隔离和准备衔接；浏览器覆盖转换后的深度进入上传。完整测试 289 项通过（86 Rust、101 Node、102 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：不接受投影矩阵，不自动读取 Three.js 相机或处理动画变换；高阶 SH、真实模型流式加载和主场景接入尚未实现。公式参考 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/) 与 [`gsplat` rasterization](https://docs.gsplat.studio/main/apis/rasterization.html)，未使用其代码、模型、实验数据或性能结论。

## 2026-10-28 · 训练 PLY 输入

- 新增 `parseGaussianSplatPly()`：接收原始 3DGS 训练代码写出的二进制小端 PLY，输出独立的模型空间中心、协方差、激活后不透明度和线性 RGB。此前光栅准备只能接收调用方手工提供的数组。
- 新增 Rust/WASM 的 log-scale 与 `[w, x, y, z]` 四元数协方差激活；输出写回 f32 后检查正定性。0 阶 SH 颜色会还原为 RGB 并截断负通道，字段顺序可变的 PLY 仍按名称读取。
- Node 覆盖乱序字段、未知标量、截断/格式/字段/旋转拒绝及准备衔接；浏览器回归覆盖 PLY 到准备和上传的 DC 颜色保持。
- 验证：287 项测试通过（84 Rust、101 Node、102 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：仅支持原始二进制小端 f32 顶点布局，只使用 0 阶 SH；不支持高阶视角相关颜色、坐标变换、流式加载、色彩管理、曝光或色调映射。参考 [原始 PLY 属性与激活](https://github.com/graphdeco-inria/gaussian-splatting/blob/main/scene/gaussian_model.py) 与 [SH 常数](https://github.com/graphdeco-inria/gaussian-splatting/blob/main/utils/sh_utils.py)，未使用其代码、模型、实验数据或性能结论。

## 2026-10-28 · 高斯线性 RGB 合成

- `prepareGaussianRaster()` 现在接收可选的非负线性 RGB 并随紧凑深度顺序重排；缺省输入写入白色。此前独立 pass 只输出灰度 alpha，颜色无法进入高斯记录。
- 上传记录扩展为 15-f32（60 字节），`GaussianRasterRenderer` 读取 RGB 属性并以预乘 alpha 合成。颜色、上传缓冲缩容和上下文恢复均按新布局校验。
- Node 回归覆盖深度重排、白色缺省、畸形与负色拒绝；WebGL2 回归确认红色和青色记录在各自中心保留正确颜色分量。
- 验证：282 项测试通过（82 Rust、99 Node、101 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：当前只支持调用方提供的线性 RGB，不加载高斯资产，不计算视角相关 SH、色彩空间转换、曝光或色调映射；该功能不代表真实模型的画质、GPU 时间或帧率。参考 [`gsplat` rendering`](https://github.com/nerfstudio-project/gsplat/blob/main/gsplat/rendering.py) 与 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/)，未使用其代码、模型、实验数据或性能结论。

## 2026-10-28 · 高斯瓦片连续记录分批

- `GaussianUploadBuffers` 新增连续局部 ID 段迭代，`drawTiles()` 对每段执行一次实例化提交。此前每条瓦片引用都会单独提交；现在仅合并相邻记录，跳号或逆序会保留独立段和原有混合顺序。
- 16 像素网格的 52 条引用仍与全屏紧凑路径逐字节一致，浏览器回归确认实际提交数小于引用数、scissor 状态和区域不变；Node 回归覆盖连续段与非连续 ID 拆段。
- 验证：280 项测试通过（82 Rust、98 Node、100 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：该路径仍在 CPU 侧迭代，不能对任意稀疏 ID 批量提交，未接入颜色/SH、纹理或主页面，也未测量 GPU 时间、帧率或端到端性能。参考 [`gsplat` rasterization](https://github.com/nerfstudio-project/gsplat/blob/main/docs/source/apis/rasterization.rst) 与 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/)，未使用其代码、模型、实验数据或性能结论。

## 2026-10-28 · 高斯瓦片绘制路径

- `GaussianUploadBuffers` 新增只读瓦片元数据与局部 ID 迭代；外部数组在 `update()` 后改写不会影响瓦片调度。此前上传缓冲虽保存了瓦片引用，独立光栅 pass 并未消费它们。
- `GaussianRasterRenderer.drawTiles()` 按行优先瓦片—局部 ID 顺序设置 scissor，并校验瓦片网格与绘制尺寸。每条引用配置其交错记录后单实例提交，调用结束恢复调用方 scissor 状态和区域。
- 16 像素网格的 52 条引用与全屏紧凑路径逐字节一致；单元测试确认元数据与局部 ID 顺序，浏览器测试确认像素和非默认 scissor 状态。
- 验证：279 项测试通过（82 Rust、97 Node、100 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：当前实现每条引用一次提交，尚未实现基于实例 ID 的批量瓦片提交、颜色/SH、纹理或主页面接入；该正确性路径不代表 GPU 时间、帧率、显存或 draw call 收益。参考 [`gsplat` rasterization](https://github.com/nerfstudio-project/gsplat/blob/main/docs/source/apis/rasterization.rst) 与 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/)，未使用其代码、模型、实验数据或性能结论。

## 2026-10-28 · 独立高斯光栅 pass

- 新增 `GaussianRasterRenderer`：固定交错上传记录现在可由独立 WebGL2 pass 直接绘制。此前只有 VBO 数据准备和手写测试着色器，没有可复用的绘制器。
- 绘制器读取中心、范围、逆协方差、不透明度和裁切系数，以预乘 alpha 执行 CDF 裁切与源顺序合成；上下文恢复时先重传上传缓冲，再新建 shader/VAO。调用结束后恢复 program、VAO、数组缓冲、viewport 和混合状态。
- 真实 WebGL2 回归中，裁切相对未裁切有 23,264 个不同 RGBA 通道；恢复前后裁切图逐字节一致，并覆盖调用方混合状态恢复。
- 验证：277 项测试通过（82 Rust、96 Node、99 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：当前 pass 不读取瓦片引用、颜色、球谐、纹理或深度/透明度策略，未接入首页 Mesh 场景；该合成回归不代表 GPU 时间、帧率、显存、真实模型画质或完整 3DGS。参考 [`gsplat` rasterization](https://github.com/nerfstudio-project/gsplat/blob/main/docs/source/apis/rasterization.rst) 与 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/)，未使用其代码、模型、实验数据或性能结论。

## 2026-10-28 · 高斯上传缓冲恢复

- 新增 `GaussianUploadBuffers`：高斯上传记录现在会由资源层保存独立 CPU 副本，并维护交错数据和瓦片两类 WebGL2 缓冲。此前调用方需直接创建缓冲，且上下文恢复后没有可重传的资源状态。
- 容量足够的记录更新改为 `bufferSubData`，缩减记录不会收缩已有 VBO；移除瓦片时释放其缓冲。上下文丢失时不再暴露旧句柄，恢复后使用最新副本重建并重传。
- 上传后核验实际缓冲容量，静默分配失败会清理句柄并允许后续更新重试。浏览器回归覆盖 3 条记录缩减到 2 条时复用 144 字节 VBO、真实 `WEBGL_lose_context`、恢复前写入和恢复后读回；单元测试覆盖副本隔离、瓦片释放、畸形上传和分配失败重试。
- 验证：276 项测试通过（82 Rust、96 Node、98 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：该资源层尚未连接主高斯绘制器，不管理 VAO、shader、纹理或实际 draw call；容量复用和恢复测试不代表 GPU 时间、帧率、显存收益或完整场景恢复时间。参考 [3D Gaussian Splatting](https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/) 与 [`gsplat` rasterization API](https://github.com/nerfstudio-project/gsplat/blob/main/docs/source/apis/rasterization.rst)，未使用其代码、模型、实验数据或性能结论。

## 2026-10-27 · 高斯上传数据打包

- 新增 `packGaussianRasterUpload()` 与 `GAUSSIAN_RASTER_UPLOAD_STRIDE`：将紧凑视图转换为每项 12-f32 的交错记录，包含屏幕中心、范围、逆协方差、不透明度、裁切系数和启用位。此前准备结果仍是分散数组；现在可直接按固定属性偏移上传实例缓冲。
- 复制源 ID 和瓦片偏移—引用缓冲，后者始终引用紧凑记录；拒绝数组长度不匹配、重复源 ID、非正定协方差、无效瓦片偏移及溢出 f32 的逆矩阵。
- WebGL2 回归将三项记录写入 144 字节 VBO，以一次实例化绘制读取所有属性；瓦片缓冲为 980 字节、52 条引用，裁切相对未裁切有 23,264 个不同通道，未出现 WebGL 错误。
- 验证：273 项测试通过（82 Rust、94 Node、97 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：该接口只生成 CPU 侧上传数据，不创建、复用或恢复 GPU 资源，也未接入主渲染器、SH 或真实高斯资产。参考 [`gsplat` rasterization API](https://github.com/nerfstudio-project/gsplat/blob/main/docs/source/apis/rasterization.rst) 与 [XClipGS](https://arxiv.org/abs/2608.07760)，未使用其代码、模型、实验数据或性能结论。

## 2026-10-27 · 高斯视图准备链路

- 新增 `prepareGaussianRaster()`：将不透明度/支持范围筛选、投影、可选滤波、范围、视口筛选与深度排序收敛为一份紧凑相机视图数据，可选生成半空间裁切系数和瓦片分箱。此前调用方必须自行维护每阶段的局部索引与源 ID；现在 `originalIds` 和瓦片局部 ID 的语义固定并保持对齐。
- 四项输入的回归中，支持范围保留四项、视口移除一项离屏候选，输出源 ID 为 `[2, 1, 0]`；16 像素瓦片有 52 条局部引用。WebGL2 将准备数据送入 CDF 片元路径，裁切相对未裁切有 23,264 个不同通道、1,976 个可见像素。
- 验证：270 项测试通过（82 Rust、92 Node、96 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：接口不创建 GPU 资源，未加载高斯资产、未实现 SH 或主渲染器上传；中心深度排序与局部瓦片引用不解决逐像素遮挡。参考 [`gsplat` rasterization API](https://github.com/nerfstudio-project/gsplat/blob/main/docs/source/apis/rasterization.rst) 与 [XClipGS](https://arxiv.org/abs/2608.07760)，未使用其代码、模型、实验数据或性能结论。

## 2026-10-27 · 高斯半空间裁切系数

- 新增 `gaussian_halfspace_clip_coefficients()`：以相机空间半空间和投影 Jacobian 生成每个高斯的 `[kx, ky, h]`，片元可用条件高斯 CDF 调整 alpha。此前跨近平面的候选只能保留或丢弃，不能表达单个高斯在平面两侧的连续覆盖变化。
- 平面法线与偏移一起归一化；`[0, 0, -1], -near` 可表达 `z ≥ near`。接口与投影一致地校验 f32 屏幕协方差，并拒绝无效焦距、平面、中心或协方差；退化条件方差以 `1e-8` 保持系数有限。
- 独立 Node 公式参考核对 4,097 项协方差。256×192 WebGL2 斜切面回归中，左右 alpha 为 15、0，中心 CDF 因子为 0.4723179，1,166 个像素可见；267 项测试通过（82 Rust、90 Node、95 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。
- 限制：当前只准备裁切系数，主渲染器尚未上传系数或执行 CDF；结果只适用于局部仿射 EWA 近似，不代表完整场景的近裁剪、混合质量、GPU 时间或帧率。参考 [XClipGS](https://arxiv.org/abs/2608.07760)；未使用其代码、模型、实验数据或性能结论。

## 2026-10-27 · 高斯瓦片内稳定深度排序

- 新增 `gaussian_tile_depth_order()`：保留分箱偏移表，对每个瓦片内的高斯 ID 按中心深度远到近稳定排序。此前分箱只保留调用方顺序；现在可直接为透明混合生成独立的瓦片内顺序，同深度及正负零保持输入相对顺序。
- 接口完整校验有限深度、偏移从零开始且单调、末项与 ID 数一致、索引范围及同一瓦片内重复 ID；同一 ID 在不同瓦片仍可复用。失败时不返回部分结果。
- 4,097 项的独立 JavaScript 稳定排序参考与 WASM 输出一致。256×192 WebGL2 用例中，8 个重叠候选生成 23 条瓦片引用；瓦片内排序与全局远到近参考逐通道一致，故意跳过局部排序有 1,651 个不同通道。
- 限制：排序仅使用中心深度，在 CPU/WASM 完成；未实现 GPU 键值排序、逐像素遮挡或真实模型帧率测量。参考 [`gsplat` 瓦片排序说明](https://github.com/nerfstudio-project/gsplat/blob/main/docs/source/apis/rasterization.rst) 与 [WebGPU Gaussian Splatting](https://github.com/lu-m-dev/WebGPU-gaussian-splatting)，未使用其代码、模型或性能数据。
- 验证：262 项测试通过（80 Rust、88 Node、94 Chromium），strict、原生/wasm32 Clippy 与生产构建通过。

## 2026-10-27 · 高斯屏幕瓦片分箱

- 新增 `gaussian_tile_bins()`：将筛选后的二维高斯范围编入行优先瓦片，返回偏移表和原始高斯 ID，保留候选顺序及与瓦片边界相交的项；此前调用方只能逐项全屏遍历候选。
- 4,097 项范围与独立行优先参考一致。256×192 WebGL 用例中，8 个候选生成 25 条瓦片引用；按瓦片 scissor 绘制与逐项全屏绘制逐通道一致，均有 4,387 个可见像素。
- 单次上限为 1,000,000 个瓦片和 4,000,000 条引用，超出整批拒绝。分箱不排序、不提交 GPU 命令，也不代表帧率提升；该用例的瓦片路径有 25 次绘制提交，仅用于验证覆盖。
- 参考 [gsplat tile_size](https://docs.gsplat.studio/main/apis/rasterization.html) 与 [TileGS](https://arxiv.org/abs/2609.03613)，未采用其 GPU 分桶、局部深度策略或性能数据。
- 验证：259 项测试通过（78 Rust、87 Node、94 Chromium），strict、原生/wasm32 Clippy 与生产构建通过；覆盖边界相交、整批拒绝、引用上限、独立分箱差分和 WebGL 像素对照。

## 2026-10-27 · 屏幕低通滤波与不透明度补偿

- 新增 `gaussian_filter_screen_covariances()`：为投影二维协方差加入各向同性滤波方差，并按返回 f32 协方差的行列式比补偿峰值不透明度。此前下游只能使用未滤波协方差；现在可在范围、视口筛选和光栅前使用同一份滤波后数据。
- 4,097 组正定 f32 协方差与 f64 公式参考一致，零滤波按位保留输入。512×512 单高斯 WebGL 回归中，alpha 字节和从 12,166 变为 12,152，解析连续积分相对差小于 `2e-6`；该结果不等同于真实模型的画质或帧率。
- 连续积分补偿不保证 alpha 混合、阈值丢弃、多个高斯重叠或不同分辨率下的像素亮度、PSNR/SSIM 一致；未接入三维平滑、真实近平面裁切或 SH 着色。公式参考 [gsplat antialiased rasterization](https://docs.gsplat.studio/main/apis/rasterization.html) 与 [Mip-Splatting（CVPR 2024）](https://openaccess.thecvf.com/content/CVPR2024/html/Yu_Mip-Splatting_Alias-free_3D_Gaussian_Splatting_CVPR_2024_paper.html)。
- 验证：253 项测试通过（76 Rust、84 Node、93 Chromium），strict、原生/wasm32 Clippy 和生产构建通过；覆盖输出 f32 对齐、能量补偿、非法整批、范围衔接及实际 WebGL 像素读取。

## 2026-10-26 · 保留跨近平面的高斯支持范围

- 新增 `gaussian_clip_depth_support_indices()`：根据三维协方差的 z 支持范围与 alpha 阈值筛选近远平面候选，保留跨近平面、相切项、原始索引和候选顺序；f64 端点向外扩展以避免相切项因舍入漏筛。
- 4,097 组有限 f32 协方差与 f64 公式参考一致。浏览器用例中，4 个不透明候选按中心筛选仅余 1 个，支持范围筛选保留 3 个；3 个候选的画面有 4,303 个可见像素，错误地丢弃跨平面项会产生 14,627 个不同 RGBA 通道。
- 该接口只决定候选，不裁切椭球几何，也不解决近平面附近的透视近似或完整 3DGS 光栅化；没有真实模型性能或画质结论。参考 [gsplat 近远平面参数](https://docs.gsplat.studio/main/apis/rasterization.html)、[Gaussian Point Splatting](https://doi.org/10.1145/3811272) 和[项目实现](https://github.com/JorisAR/gaussian-point-splatting)。
- 验证：247 项测试通过（74 Rust、81 Node、92 Chromium），strict、原生/wasm32 Clippy 和生产构建通过；覆盖交叉近远面、阈值边界、正定协方差、非法整批和像素负对照。

## 2026-10-26 · 剔除完全离屏的高斯范围

- 新增 `gaussian_viewport_indices()`，按屏幕中心与半宽/半高筛选视口相交范围，保留相切项、原始索引和候选顺序；零面积范围排除，端点采用 f64 向外舍入。
- 合成 WebGL 用例的绘制提交从 28 次降为 24 次，3,635 个可见像素与未筛选参考 RGBA 一致，f32 和 binary16 两条路径均通过。只检查中心的负对照会漏掉边缘像素，产生 2,161 个不同通道；另用精确整数参考核对 4,097 个随机范围。
- 输入范围应覆盖实际绘制几何，半精度路径按解包后的范围筛选；接口不做遮挡或精确椭圆裁剪，未宣称真实模型 FPS 提升。设计参考 [WebSplatter 预处理](https://arxiv.org/html/2602.03207v1#S3.SS2)，[研究说明](docs/gaussian-rendering.md)同步记录最新的 SOG 环境加载预算选项。
- 验证：241 项测试通过（72 Rust、78 Node、91 Chromium），strict、原生/wasm32 Clippy 和生产构建通过；覆盖极端端点、次正规数、空候选、零面积及非法批次。

## 2026-10-26 · 投影前筛选近远深度候选

- 新增 `gaussian_clip_depth_indices()`，按 `near ≤ depth ≤ far` 筛选高斯中心，保留原始索引与候选顺序。相机后方、零深度及范围外中心可在投影前移除，近远边界项保留，支持无限远上界。
- 65,537 项输入与 JS 筛选/排序对照一致。浏览器用例将 8 项中的 7 个不透明度候选缩为 3 个深度候选，避免后方中心中断投影；后续绘制有 2,074 个可见像素，与未压缩范围参考 RGBA 一致。
- 此处按中心筛选，不裁切跨平面的椭球、不做视口剔除，未给出真实模型帧率收益。参考 [gsplat 近远平面参数](https://docs.gsplat.studio/main/apis/rasterization.html) 与 [WebSplatter 预处理](https://arxiv.org/html/2602.03207v1#S3.SS2)。
- 验证：233 项测试通过（69 Rust、75 Node、89 Chromium），strict、原生/wasm32 Clippy 和生产构建通过；覆盖相邻 f32、边界相等、次正规深度、空候选及非法批次。

## 2026-10-26 · 拒绝舍入退化的高斯投影

- 投影在转换为 f32 后检查二维协方差正定性。远距离下溢和离轴舍入原先会返回零矩阵、奇异或非正定矩阵，直到计算范围时才失败；现在直接报出问题高斯索引，整批不返回部分结果。
- 保留最小正 f32 方差，不增加固定半径。128 组各向异性输入与透视映射数值差分对照；浏览器验证拒绝后的正常调用，以及投影、范围、排序、打包到透明绘制的衔接。
- 参考 [gsplat 的投影与滤波参数](https://docs.gsplat.studio/main/apis/rasterization.html)、[Mip-Splatting](https://niujinshuchong.github.io/mip-splatting/)。本改动只约束数值输出，未加入抗锯齿滤波、不透明度补偿或真实模型帧率优化。
- 验证：227 项测试通过（67 Rust、72 Node、88 Chromium），strict、原生/wasm32 Clippy 和生产构建通过。衔接用例有 3,464 个可见像素，RGBA 与未压缩参考一致。

## 2026-10-25 · 接入三维高斯投影内核

- 新增 `gaussian_project_covariances()`：将相机空间三维协方差按透视 Jacobian 投影为像素空间二维协方差，同时返回像素中心和深度，结果可直接接入范围收紧、排序与 binary16 打包。
- 使用 f64 完成协方差乘法，验证交叉项、正定性、相机前方深度和整批原子拒绝；Node 与 Chromium 均直接调用 WASM 结果。
- 参考 [`gsplat` 投影 API](https://github.com/nerfstudio-project/gsplat/blob/main/docs/source/apis/rasterization.rst)；当前仍未接入 PLY/其他高斯资产、SH 着色或完整 GPU 光栅化，宽视场/近裁剪面仍需精确椭球投影。
- 验证：221 项测试通过（65 Rust、69 Node、87 Chromium），strict、原生/wasm32 Clippy 和生产构建通过。

## 2026-10-25 · 保留压缩后的高斯边缘

- 修复 binary16 最近舍入缩小包围范围的问题：半宽约 2048.75 像素原先变为 2048，可能漏画边缘；现在向外取到 2050。极小正范围不再归零，真正的零支持仍保持为零。
- 遍历全部 31,744 个非负有限 binary16 编码及相邻区间；WebGL2 实际解包后，旋转/重叠椭圆、阈值边界、大范围边缘三组像素均与 f32 对照一致。大范围旧舍入负对照有 3 个 RGBA 通道不同，修复后为 0。
- 每项仍为 4 字节编码数据；向外舍入可能增加候选片元，不据此推断 GPU 带宽或帧率收益。范围压缩设计参考 [WebSplatter 预处理](https://arxiv.org/html/2602.03207v1#S3.SS2)，使用约定与复现方式见[高斯光栅化准备](docs/gaussian-rendering.md#轴数据压缩)。
- 验证：216 项测试通过（63 Rust、67 Node、86 Chromium），strict、原生/wasm32 Clippy 和生产构建通过。

## 2026-10-24 · 高斯轴数据压缩

- 新增 `gaussian_pack_half_extents()`，将屏幕半宽/半高按 binary16 打包为每个高斯一个 `u32`，后续 GPU 上传带宽从 8 字节降到 4 字节；输入顺序和零支持项保持不变。
- 覆盖 round-to-nearest-even、最大有限 binary16、次正规值、非法范围和奇数长度；Node 解包检查典型值误差，未宣称真实模型画质等价。
- 参考 WebSplatter 将投影椭圆轴压为 16-bit 后传入光栅阶段：[论文预处理](https://arxiv.org/html/2602.03207v1#S3.SS2)。本接口只负责 CPU/WASM 打包，不包含 WebGPU 管线。
- 验证：211 项测试通过（62 Rust、66 Node、83 Chromium），strict、Clippy 和生产构建通过。

## 2026-10-24 · 高斯稳定深度排序

- 新增 `gaussian_depth_order()`，用四轮 8-bit 基数排序生成从远到近的候选索引；保留完整 f32 深度，相等深度和正负零保持输入顺序，拒绝重复及无效索引。
- 65,537 个深度的 WASM 结果与 JS 稳定排序一致；重叠高斯的透明混合与参考顺序逐像素一致，中心颜色符合解析结果。完整测试集为 207 项。
- 当前为 CPU/WASM 准备内核，不做视锥剔除或逐像素深度排序，尚无真实 3DGS 场景帧率收益结论。
- 参考：[WebSplatter 排序设计](https://arxiv.org/html/2602.03207v1#S3.SS3)。[研究说明](docs/gaussian-rendering.md)同步记录 [Gaussian-Splat-Lite 1.4.2](https://github.com/WilliamLiu-1997/Gaussian-Splat-Lite/blob/8576bb70d6f26884f7ca69ddf7f9b3b303e41484/CHANGELOG.md) 的随机渲染与去噪更新。

## 2026-10-24 · 稳定高斯索引压缩

- 新增 `gaussian_visible_indices()`，返回达到不透明度阈值的原始索引，保留输入顺序和等于阈值的项。后续步骤可直接遍历有效高斯，无需重复检查零支持范围。
- 合成 WebGL 回归将后续遍历项从 28 个压缩到 20 个，透明混合顺序及 RGBA 像素保持一致。筛选本身仍扫描全部输入；尚无真实场景总耗时或帧率收益结论。
- 覆盖空列表、阈值边界、非法输入、百万项限制和返回副本；验证及使用约定见[高斯光栅化准备](docs/gaussian-rendering.md)。
- 参考：[WebSplatter 预处理与排序](https://arxiv.org/html/2602.03207v1#S3)、[项目实现](https://github.com/websplatter/WebSplatter/tree/16bb06e86b8fb12193d4bb4cd2b0b3d4f3ab62be)。本接口只进行不透明度筛选，不做深度排序。

## 2026-10-24 · 高斯支持范围收紧

- 新增 Rust/WASM `gaussian_screen_bounds()`，按不透明度与 alpha 阈值收紧屏幕四边形，跳过阈值以下高斯；保留等于阈值的中心样本。
- 28 个合成高斯的 WebGL 测试中，提交面积减少 **61.10%**，RGBA 像素完全一致。该指标是四边形面积，尚无真实模型 FPS 或画质提升结论；目前是 3DGS 准备内核，完整高斯管线待接入。
- 验证：196 项测试覆盖旋转椭圆、极端方差、阈值边界和非法输入；strict、Clippy 与生产构建通过。
- 参考：[WebSplatter 论文](https://arxiv.org/abs/2602.03207)、[对应实现](https://github.com/websplatter/WebSplatter/tree/16bb06e86b8fb12193d4bb4cd2b0b3d4f3ab62be)。[研究说明](docs/gaussian-rendering.md)另记录 Gaussian-Splat-Lite 1.4.1 和 3DGEER 的适用边界。

## 2026-10-23 · 相机矩阵乘法精度

- 修复 TS 相机矩阵乘法逐项写入 f32，导致大数抵消后的偏移丢失或中间结果提前溢出的问题。现在使用 Number 累加，完成每个元素后再写入 f32；`1e8 + 0.5 - 1e8` 保留 0.5。
- 相机矩阵输入需为 16 个有限值，最终乘积超出 f32 范围时明确拒绝，输入数组不变。轨道相机组合结果与 Three.js 的一次最终舍入对齐。
- 验证：57 项 Node、15 项相机/对照/恢复浏览器回归、strict 和生产构建通过，包含抵消、溢出和两种绘制路径的像素对照；完整 CI 测试集为 187 项。
- 该修复只改善 CPU 矩阵组合。输入和输出仍为 f32，不恢复已丢失的精度，也不改变 GPU 顶点计算或深度精度。

## 2026-10-23 · 上下文恢复回调重入

- 修复恢复回调中调用 dispose 后，状态又被改为 ready 或 failed 的问题。现在 disposed 保持终止，回调后续返回或抛错均不会重新启用生命周期管理器。
- 阻止恢复回调同步重入造成的重复重建与重复就绪通知。重建失败会解除重入锁，未释放的实例仍可在下一次上下文周期恢复。
- 验证：54 项 Node、16 项上下文与资源浏览器回归、strict 和生产构建通过。新增四类回调释放/异常/嵌套事件回归，检查通知顺序及下一轮恢复；完整 CI 测试集为 182 项。
- 重建接口仍为同步回调，不负责取消调用方的异步任务；GPU 资源由所有者释放，`ContextLifecycle.dispose()` 本身只停止生命周期监听。

## 2026-10-23 · 三角形级射线查询

- 新增 Rust `ray_triangle_hits()`，对索引三角形返回交点参数和三个顶点的重心权重。此前只有包围盒候选，现在可排除包围盒空白区域，并由调用方选择最近表面。
- 支持双面或背面剔除、闭区间参数限制及表面起点；计算使用 f64，保留非归一化方向的参数含义。顶点和索引完整校验后求交，非法批次不返回部分结果。
- 验证：174 项测试通过，包含 256 三角形 Three.js 差分、25 组尺度组合、典型共享边/退化输入，以及两条绘制路径的遮挡和顶点更新；strict、原生/wasm32 Clippy 和生产构建通过。
- 查询仍逐三角形扫描，射线和顶点必须在同一坐标系；场景坐标转换、对象映射和 BVH 尚未接入。边界附近受浮点舍入影响，不保证任意近退化或共享边输入下的无缝命中。

## 2026-10-22 · 极小四元数归一化

- 修复有限非零四元数因长度小于 1e-12 被误判为零的问题。现在接受全部非零 f32 输入，包括 `[0, 0, 0, 2^-149]`，归一化后正确得到单位旋转；构造、单个/批量更新与矩阵合成接口行为一致。
- 保留全零、NaN 和 Infinity 的拒绝，批次中任一输入无效时不改写已有变换或准备好的队列。长度计算继续使用 f64。
- 验证：164 项测试通过，覆盖正负缩放、次正规数、36 组 Three.js 差分，以及两条绘制路径的编辑、失败保留和上下文恢复；strict、原生/wasm32 Clippy 和生产构建通过。
- 该修复不恢复输入转成 f32 前已丢失的分量；所有分量已下溢为零时仍拒绝，不承诺任意缩放后的舍入结果表示完全相同的旋转。

## 2026-10-22 · 射线包围盒候选

- 新增 Rust `ray_aabb_intervals()`，可直接使用世界 AABB 查询结果，批量返回射线进入/离开的参数区间；未命中为 `[-1, -1]`。此前只能读取包围范围，现在可进一步筛选射线候选。
- 支持范围裁剪、盒内起点、平行轴、负零方向分量和退化盒。f64 计算及保守舍入覆盖极小非零方向和极大参数，不将结果缩回 f32；输入无效时整批拒绝。
- 验证：157 项测试通过，包含 512 盒 Three.js 差分、72 组精确有理数区间检查及两条绘制路径的遮挡/移动验证；strict、原生/wasm32 Clippy 和生产构建通过。
- 方向不自动归一化，t 是射线参数，单位方向时才对应距离。结果保持输入顺序，属于包围盒粗筛，不代表精确命中模型表面；当前逐盒扫描，BVH 与三角形拾取尚未实现。

## 2026-10-22 · 世界 AABB 查询

- 新增 `SceneGraph.world_aabbs(nodes, local_bounds)`。此前只提供绘制用的包围球剔除，现在可批量读取局部盒在世界坐标中的轴对齐范围，供碰撞粗筛和空间索引使用。
- 支持层级、旋转、镜像、剪切和零尺寸盒；f64 区间累加与 f32 向外舍入避免范围缩小。失效场景、非法输入或无法表示的结果整批报错，原场景和已准备的队列不受查询影响。
- 验证：146 项测试通过，包含 512 节点 Three.js 差分、42 组 BigInt 精确角点检查、数值边界及两种绘制路径的像素覆盖；strict、原生/wasm32 Clippy 和生产构建通过。
- 查询要求先更新世界矩阵，输出为独立副本；它不自动替换现有剔除策略，也不执行射线或精确相交。范围相对于存储的 f32 矩阵保守，大数抵消时可能变宽，不提升输入或 GPU 投影精度。

## 2026-10-21 · GPU 资源统计

- 新增 `Engine.resourceStats()` 与 Rust `resource_stats()`，可读取缓冲、VAO、program 数量，以及顶点、索引和实例矩阵的分配字节数。此前只能从外部拦截 WebGL 调用检查，现在可直接在加载、编辑和释放后读取快照。
- 共享几何只计一次，实例矩阵按容量统计；拓扑替换成功更新字节数，失败保留原值。上下文丢失、重建失败和引擎释放后返回零 GPU 资源，恢复后反映最新数据。
- 验证：135 项测试通过。两条路径的统计与真实 WebGL 对象及缓冲容量对齐，覆盖 16 次扩缩容、失败回滚、恢复、零容量缓冲和快照生命周期；strict、原生/wasm32 Clippy 和生产构建通过。
- 统计不查询 GPU 缓冲存储，不包含驱动开销、帧缓冲、CPU/WASM 数据或替换时的瞬时峰值，不能当作实际显存占用。底层快照需要单独 free，TS 接口自动处理。

## 2026-10-21 · GPU 采样诊断

- JSON 新增 `gpuDiagnostics`，区分查询分配失败、队列达到上限、无效时长、等待结束仍未返回，以及扩展缺失和 disjoint。此前只能看到样本不全，无法区分这些原因；现在按组汇总各轮计数。
- 诊断在释放查询前保存独立快照，不增加 GPU 查询或同步等待。样本不完整时仍不计算 GPU 中位数，CPU 与帧间隔结果继续保留。
- 验证：132 项测试通过。两种绘制路径覆盖六类查询状态、四轮汇总、原始样本数量和对照组不受影响；strict、原生/wasm32 Clippy 和生产构建通过。
- 诊断只记录观察到的查询状态，不推断驱动故障或硬件性能；disjoint 会使整组 GPU 结果失效，轮数和查询计数不能相加作为缺失帧数。schemaVersion 3 保留，新增字段不改变既有字段含义。

## 2026-10-21 · 重建失败后的上下文恢复

- 修复资源重建失败后，后续上下文丢失和恢复被忽略的问题。新的上下文周期会重新释放旧资源并尝试重建，成功后清除错误；重复恢复事件和逐帧检查不会反复触发分配。
- 引擎页不再因一次重建失败永久停用。失败期间显示错误、禁止绘制和跑分，恢复后保留场景、相机与暂停状态，并重新启用控件。
- 验证：122 项测试通过，覆盖连续两次分配失败、第三次恢复、恢复前零绘制、等待期间无重复分配，以及两种绘制路径的像素一致性；strict、原生/wasm32 Clippy 和生产构建通过。
- 重试依赖浏览器提供新的上下文恢复事件，不主动循环申请资源；没有后续恢复时仍需刷新。故障注入不代表永久驱动故障的恢复能力。

## 2026-10-20 · 缓冲容量分配校验

- 修复实例矩阵缓冲未取得请求容量时，渲染器仍构造成功的问题。现在检查实际字节数，失败后释放缓冲及 program 并返回明确错误。
- 旧 RustRenderer 对顶点、索引、矩阵和颜色缓冲统一检查容量；上传失败时释放全部已创建资源，避免留下半初始化的渲染器。零实例的零字节缓冲仍可使用。
- 上下文恢复时同样校验容量，分配失败后保持 failed 状态，禁止提交绘制；解除故障后可重新创建引擎。
- 验证：118 项测试通过，覆盖五个存储分配位置、失败清理、零容量、重新创建和恢复失败阻断；strict、原生/wasm32 Clippy 和生产构建通过。故障注入验证错误处理，不等同于真实驱动显存耗尽测试。

## 2026-10-19 · 几何体拓扑替换

- 新增 `Engine.replaceGeometry(id, positions, indices)` 和 Rust `replace_geometry()`，允许已有几何体改变顶点数与三角形索引，保持资源 ID、材质和场景引用。
- 新缓冲与 VAO 创建、上传并检查容量后才替换旧几何；输入或分配失败时释放临时资源并保留原几何。成功后同步所有引用组的包围球，上下文恢复使用最新拓扑。
- 验证：115 项测试通过。两种绘制路径覆盖 32 次扩容/缩容、共享引用、三角形统计、五类分配失败、旧资源释放及两次上下文恢复；strict、原生/wasm32 Clippy 和生产构建通过。
- 替换期间新旧 GPU 资源短暂共存，会增加峰值占用；固定拓扑的频繁更新仍使用 `updateGeometry()`。该接口不负责新增或卸载几何体。

## 2026-10-19 · 固定拓扑的几何更新

- 新增 `Engine.updateGeometry(id, positions)` 和 Rust `update_geometry()`，可更新已有顶点位置，复用缓冲和 VAO，顶点数量与索引拓扑保持不变。
- SDK 自动重算所有引用组的局部包围球，并使旧队列失效；受影响组的自定义包围球会被替换，其他组保留。球心按 f32 存储后计算半径并向外舍入，基础几何体半径也不再向内舍入。
- 顶点、索引和批次映射独立保存，外部输入修改不会改变恢复后的几何；上下文丢失期间可更新，恢复时使用最新顶点。非法输入不覆盖原几何。
- 验证：112 项测试通过。两种路径连续更新 64 次未新建 GPU 对象，检查共享几何跨材质引用、剔除、退化三角形和两次上下文恢复；strict、原生/wasm32 Clippy 和生产构建通过。更新仍有 CPU 复制、包围体计算和上传成本，改变拓扑或资源数量仍需重建。

## 2026-10-19 · 材质原地更新

- 新增 `Engine.updateMaterial(id, color, unlit)` 和 Rust `update_material()`，已有材质的颜色及光照开关可在下一帧生效，所有共享该材质的对象同步变化，无需重建场景、几何体或批次。
- 材质参数独立保存，上下文丢失期间可继续修改，恢复后使用最新值；修改外部输入或颜色数组不会改变已保存的参数。
- 无效 ID、非有限或越界颜色、稀疏数组会被拒绝且保留原材质；dispose 后禁止更新。材质增删、纹理与透明度暂未支持。
- 验证：104 项测试通过。两种绘制路径连续更新 64 次未新建 program、buffer 或 VAO，像素、共享引用、无效编辑和两轮上下文恢复均通过；strict、原生/wasm32 Clippy 和生产构建通过。

提交：[db3aa55](https://github.com/sakorman/three-wasm-rust/commit/db3aa553dc4c5172a38aec6fed018480caa97362)

## 2026-10-16 · 点投影的数值校验

- 修复 `transform_points()` 将有效的小 w 误判为零的问题；等价的齐次矩阵缩放不再仅因绝对阈值而失败。
- 点变换的乘加与齐次除法使用 f64 中间值，完成除法后写回 f32，避免中间乘积溢出把有限结果变成 Infinity 或 NaN。
- 零 w 或最终坐标超出 f32 范围时，整次调用报错并给出点编号；输入数组不变，不返回部分结果。负 w 允许参与数学变换，接口不负责视锥裁剪。
- 验证：101 项测试通过，覆盖 Three.js 差分、等价矩阵缩放、大数抵消、批量失败及两种绘制路径的像素对照；strict、原生/wasm32 Clippy 和生产构建通过。GPU 顶点投影与原始输入精度不受此改动提升。

## 2026-10-16 · 矩阵乘法的抵消精度

- 修复大数相消时局部小偏移被舍入成零的问题。矩阵乘法使用 f64 乘积与累加，完成后再写回 f32，场景层级与公开乘法接口共用此实现。
- 避免中间乘积超出 f32、但最终结果有限时产生 NaN；单矩阵和批量接口会拒绝最终超出 f32 范围的结果。
- 更新两类性能报告的精度说明。输入、逐层世界矩阵和 GPU 数据仍为 f32，不会恢复已经丢失的输入精度，也不承诺任意量级差下都能准确抵消。
- 验证：93 项测试通过，包含 Three.js 数学差分、脏更新/全量更新及两种绘制路径的像素对照；strict、原生/wasm32 Clippy 和生产构建通过。

## 2026-10-15 · GPU 样本完整性

- 修复部分 GPU 查询缺失时仍显示中位数的问题。现在每个记录帧都返回有效结果后才计算；样本不全时显示“采样不全”，CPU 和帧间隔结果仍保留。
- JSON 新增 `gpuExpectedSamples`，缺失时 `gpuStatus` 为 `incomplete`、`gpuMedian` 为 null，已返回的原始样本继续保留，便于排查。
- 拒绝负数和非有限时长；避免重复 begin 覆盖活动查询，dispose 后禁止重启；disjoint 会结束并释放活动查询，保持失效状态。
- 验证：27 项 Node、36 项浏览器测试、strict 类型检查和生产构建通过。故障注入覆盖两种对照的完整 96/96 样本与缺失 72/96 样本；模拟查询不代表实际 GPU 跑分。

## 2026-10-15 · 稳定表面光照

- 修复物体移到大坐标后，表面起伏丢失、亮度异常变化的问题。法线改用去除平移的相对坐标计算。
- 叉乘前缩放表面导数，避免极大或极小缩放导致法线归一化异常；零长度法线使用环境亮度，unlit 直接输出基础颜色。
- Rust、Three.js 对照和旧实验页同步更新 shader。顶点投影仍使用 f32，这项修复不解决全部大世界坐标精度问题。
- 验证：79 项测试通过，覆盖 ±1e8 平移、1e-12 / 1e12 缩放、镜像和 unlit；CI、生产构建及线上像素检查通过。

提交：[e458cb0](https://github.com/sakorman/three-wasm-rust/commit/e458cb03cea67c5c3acc942c7c2feb7e0a86e022)

## 2026-10-15 · 拒绝失效场景提交

- 世界矩阵更新检查非有限值，层级缩放溢出时明确报告节点编号；修正变换后可恢复绘制。
- 渲染队列绑定场景版本。修改、更新或释放场景后，旧队列失效；逐对象绘制拒绝混用其他场景的队列。
- 错误检查在清屏、矩阵上传和绘制之前完成，覆盖逐对象、实例化与旧 RustRenderer。
- 验证：76 项测试通过；异常路径未提交 GPU 命令，恢复后像素与原画面一致；CI、构建和线上检查通过。

提交：[ea06345](https://github.com/sakorman/three-wasm-rust/commit/ea06345fed2ca05c593077d8d2380e4800c83eb6)

## 2026-10-14 · 保守剔除与数值边界

- 修复微小剪切下包围球半径偏小，导致画面边缘对象被误剔除的问题。
- 使用矩阵最大拉伸的保守上界计算半径；平面提取、球心与半径计算使用 f64 中间值，矩阵存储和上传仍为 f32。
- 修复极端缩放的平方上溢、下溢，以及等价投影矩阵因整体缩放被误判为退化的问题。
- 保留 Three.js 原生包围球算法，说明剪切下的差异；两边工作量不同时拒绝输出性能报告。
- 验证：68 项测试通过；剪切场景开启和关闭剔除的像素一致，CI、构建和线上检查通过。

提交：[b932673](https://github.com/sakorman/three-wasm-rust/commit/b93267393f3c7ecb9dd0c1e76d7f593d127d2600)

## 2026-10-14 · 非原点包围球

- 新增可选的 `EngineScene.centers` 和 `RenderQueue.set_bounds()`，支持球心偏离几何体局部原点；省略球心时兼容原有输入。
- 球心随完整世界矩阵变换，支持父子层级、旋转、缩放和镜像。Rust 与两种 Three.js 对照读取同一组包围球。
- 更新包围球后使旧队列失效；拒绝长度错误、非有限坐标和负半径，保留原有有效数据。
- 验证：60 项测试通过，包含 500 个包围球的差分测试、相机移动及上下文恢复。CI、构建和线上检查通过。

提交：[409b966](https://github.com/sakorman/three-wasm-rust/commit/409b966e974985cc9dc88eba7ecafb9fbc2ef3fa)

## 2026-10-13 · 镜像与负缩放

- 按世界矩阵朝向切换正面绕序，修复负缩放导致表面被错误剔除的问题，支持父节点镜像和双重镜像抵消。
- 实例化路径按几何体、材质和朝向分组；Rust 与 Three.js 均拆分正反朝向批次，保持绘制策略一致。
- 缩放符号变化后重新确定朝向与批次，逐对象路径保持场景顺序。
- 验证：54 项测试通过，包含单面三角形正反视图、批次迁移及实际绘制次数；CI、构建和线上检查通过。

提交：[43e1677](https://github.com/sakorman/three-wasm-rust/commit/43e16773c50be5e8945354ad09a24941db3d99b7)

## 2026-10-13 · 图形恢复

- 新引擎在 WebGL 上下文恢复后重建 GPU 资源，保留场景、相机与动画状态。
- 中止失效期间的性能采样，丢弃旧 GPU 查询，恢复后可重新测试。
- 修复渲染队列校验失败后可能保留上一帧绘制数据的问题。
- 新增故障注入和恢复后像素对照测试。

提交：[1160b4b](https://github.com/sakorman/three-wasm-rust/commit/1160b4b6e3cfb16ba0bd00d73040f3638f7d9896)、[c705a9f](https://github.com/sakorman/three-wasm-rust/commit/c705a9fa2c1a0d97b92356dba435bde5ac55467b)

## 2026-10-12 · 精简界面

- 删除测试口径、报告上下文和底部介绍段落。
- 状态提示缩短，释放空间给画布，保留全部结果指标。

## 2026-10-11 · 工作台界面

- 首页改成一屏工作台，集中放置参数、双画布和测试结果。
- 使用浅色操作区和固定的 Rust / Three.js 颜色标记；窄窗口将结果并排排成两列。
- 固定采样和结果区尺寸，避免按钮或数据出现时改变画布大小。
- 检查 532×863、390×844、1024×640、1280×720、1440×900 的完整结果均不溢出。
- 系统开启减少动态效果时，初始暂停场景动画。

## 2026-10-10 · 0.3.0

- 新增 Rust 逐对象 drawElements 路径，不创建实例矩阵缓冲。
- 默认对照改为两边不实例化、全量矩阵更新、场景顺序绘制，剔除默认关闭。
- 实例化优化保留为独立的成对测试。
- 采样采用 AB / BA 四轮，导出前核对两边绘制工作量。
- 增加真实 WebGL 调用统计测试，验证两边每帧普通绘制数一致且实例化调用为零。

## 2026-10-10 · 0.2.0

- Rust 场景图加入脏矩阵更新、父子变化传播和更新数量统计。
- 新增视锥剔除队列、多几何体/材质注册与自动批次绘制。
- 独立实现轨道相机、盒体、圆柱和球体；提供街区、仓库、机械阵列场景。
- 首页改为同步视角的并排对照，保留普通 Three.js Mesh 和实例化优化组。
- 新增三组串行采样、CPU 中位/P95、帧间隔、异步 GPU 查询和 JSON 报告。
- 旧的 CPU 小型测试移到 lab.html，全量矩阵计算保持可比。

## 2026-10-10 · TypeScript

- 前端、Vite / Playwright 配置和测试改用 TypeScript。
- 复用 WASM 生成类型，补齐场景数据、性能报告和页面元素类型。
- 加入 strict 类型检查，随测试和生产构建一起执行。
- Node 差分测试改用 tsx 运行，Rust 接口保持兼容。

## 2026-10-10 · 文档

- 补充场景数据布局、矩阵更新和内存管理的实现笔记。
- 整理 README，更新页面文案和截图。

## 2026-10-10 · 0.1.0

- Rust 矩阵计算、场景图和 WebGL2 实例化渲染。
- Rust、Three.js 和混合模式演示。
- 五项基准测试，支持导出 JSON。
- 7 项 Rust 测试、8 项 WASM 差分测试、5 项浏览器测试。
- GitHub Actions CI 和手动 Pages 部署。
