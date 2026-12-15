// 裙子物理（独立模块，cannon-es）
//
// 和主文件完全隔离：不引用 index.html 里的任何全局变量，一切通过 createSkirtPhysics 注入。
// 这样出问题只需要看这一个文件，也可以单独在测试页里跑。
//
// 对外方法：
//   begin(chainBones, opts)    建刚体（opts.cols = 所有裙列，见下）
//   step(dt)                   推进物理并把结果写回骨骼
//   setDrag(rowIdx, worldPos)  标记拖拽目标（rowIdx 是被抓节在"被抓列"里的行号）
//   release()                  松手
//   end()                      销毁
//
// 映射原则（和 skirt-physics-test.html 一致）：
//   骨 i 指向同列 body[i+1] 的位置，Y 轴即骨方向。不依赖 bind 姿态。
//
// ★ 2026-12-13 下午改：从"单链 + 影子球"改成"整块布料网格"。
//   旧的横向联动（addSideLinks）只给相邻列建了不带动任何骨骼的轻球，
//   而隔壁列真实骨骼的 spring 又被停了，所以拖 1 号永远不会带动 2 号。
//   现在：16 列 × 14 行全部建刚体，行与行之间点约束、列与列之间距离约束，
//   每根骨都有自己的刚体在跑。只有"被抓那一列"接受拖拽外力。
import * as THREE from 'three';
import * as CANNON from './cannon-es.js';

export function createSkirtPhysics(opts) {
  const vrm = opts.vrm;
  const report = opts.report || function () {};
  const settings = {
    gravity: -9.8,
    // cannon 的阻尼是 v *= (1-d)^dt，不是每帧乘 (1-d)！
    //   写 0.99 时每帧只衰减 0.017%，等于没有阻尼 —— 裙子会一直晃。
    //   下面这几个数按"多久衰减一半"估的：
    //     0.90 -> 1 秒剩 10%（强阻尼，用来得到"明显变化"）
    //     0.60 -> 1 秒剩 40%，拖拽时更"粘"
    linDamp: 0.90,
    linDampDrag: 0.80,     // 拖拽期间整条链收紧，压住下摆被甩出去
    angDamp: 0.90,
    angDampDrag: 0.75,
    mass: 0.040,           // 单节质量（2026-12-13 20:28 定：0.012 -> 0.04，要明显变化）。
                           //   14 节挂在顶端锚点上，最上面那节要兜 0.04×13×9.8≈5.1N。
                           //   以前这里必须小心，是因为列内约束给了力上限（linkForce 6），
                           //   自重超过上限就被拉长。现在列内是硬约束（1e6），质量不再受这个限制。
    poseMaxDegPerFrame: 6, // 骨骼每帧最大转角（度）：限速过渡，与帧率无关
    clothForceOrient: false, // 每帧按链方向强制写布片朝向（配合 fixedRotation）
    warmupSteps: 0,       // 预热关掉：它把 1.5 秒压进一帧，无论怎么平滑都是"瞬间收拢"；
                          // 约束误差已经是 0，第一帧没有冲量，让物理从 bind 逐帧演化才是真平滑     // 预热步数（1/120s 一步 → 1.5 秒）：建完静默跑稳，消掉加载时那一下抛
    clothHalfThick: 0.004,  // 半厚 = 半宽（m）：截面 8mm × 8mm 的长条，8mm 是约定的尺寸
    handColliderScale: 0.70, // 手部碰撞球半径缩放（只缩手，不缩手臂）：0.70 -> 0.034/0.040 变 0.024/0.028
    handColliderRadius: 0.04, // 手部碰撞球固定半径（m）：0.02 太小（原 VRM 手部约 0.040），手压裙子穿模；改回 0.04
    sideRange: 2,          // 列间约束连到隔几列（1 = 只连左右邻居，2 = 再连隔壁的隔壁）
    sideForce: 120,        // 列间弹簧刚度（N/m）：被拉开 1cm 给 1.2N
    sideDamp: 2.5,         // 列间弹簧阻尼（N·s/m）。临界值 2*sqrt(k*m)=4.4，取一半多
    sideSkipBottomRows: 2, // 最下面几行不连横向弹簧：那是抬底边的那股力
    sideCompressK: 0.80,   // 压缩方向刚度（相对拉伸）：0.35 时整片布被挤到收拢、看着像绞在一起
    sideMinRatio: 0.75,    // 相邻列允许压到 rest 的多少倍，再小就硬顶（防两块布叠穿）
    sideMaxRatio: 1.25,    // 相邻列允许拉到 rest 的多少倍，超过就硬顶回来（防布被手拉长/撕开）。rest 随行递减，限制距离也随行递减
    sideMaxForce: 20,      // 列间弹簧单根力上限（N）
    // 列内弯曲回弹（2026-12-15）：三连点(A,B,C)的横向弹簧 —— B 偏离直线 AC 时被拉回。
    //   力作用于刚体位置（不用 torque，见 applyBendLinks 注释）。
    bendForce: 100,        // 横向刚度 N/m（偏移 1cm 给 1.0N）
    bendDamp: 1.0,         // 阻尼（相对横向速度项）
    bendMaxForce: 3,       // 单根弯曲弹簧力上限（N）：8 太大，会把布从硬点约束里扯开
    // 形状记忆（2026-12-15）：每个布刚体被一根温和的弹簧拉回它在 hips 局部坐标系里的初始位置。
    //   拂过裙子后的回弹就靠它 —— 光靠列间/弯曲弹簧，布被整体推歪/翻过去后没有力把它带回来。
    shapeForce: 0,         // 刚度 N/m —— 默认关闭：60 太强，观感僵（回弹像被弹簧拽）；要试手感用 __skirtTune({shapeForce: N})
    // 自动落定检测（替代“固定 3 秒后记参考”）：全体布体速度连续 N 步低于阈值才认为落定
    autoSettleV: 0.02,     // m/s 阈值
    autoSettleFrames: 30,  // 连续多少步低于阈值才记参考
    shapeDamp: 1.5,        // 阻尼（相对速度项）
    shapeMaxForce: 6,      // 单刚体上限（N）
    follow: 400,           // 拖拽弹簧刚度（N/m）。抓中段要拖着上面半条链+下面半条垂边，200 跟不上（lag 8cm）
    dragDamp: 11,          // 拖拽阻尼（N·s/m）。临界 2*sqrt(k*m)=8；过阻尼，不许冲过光标
    maxForce: 20,          // 拖拽力上限（N）。40N 对 0.04kg 是一帧 16m/s，抓中间时会甩过头

    ...(opts.settings || {}),
  };

  const S = {
    world: null,
    cols: [],              // [{ bones, bodies, anchor }] 每列一条
    grabCol: 0,            // 被抓的是第几列（setDrag 的 idx 是这一列里的行号）
    allBodies: [],
    rig: [],               // 身体碰撞体 {b, bone}，每帧跟着骨骼同步位置
    cross: [],             // 列间单向弹簧 {a,b,rest,k}
    bend: [],              // 列内弯曲回弹弹簧 {a,b,rest}
    hipsRest: null,        // 形状记忆参考：hips 世界位置/朝向（每帧读）
    ready: false,
    dragIdx: -1,
    dragTarget: null,
    grabOffset: null,
  };

  // 调试探针是否开（?dbg=1）。模块不引用主文件任何全局，所以自己读一次 location。
  const DBG = (function () {
    try {
      if (/[?&]dbg\b/.test(location.search)) return true;
      return !!window.__PHYS_DBG;   // 临时开关：主文件里 set 一下就能开探针
    } catch (e) { return false; }
  })();
    let dbgN = 0;
    var _v3 = new THREE.Vector3();      // 临时向量（避免每帧 new）
    var _v4 = new THREE.Vector3();
    var _q = new THREE.Quaternion();
    var _m4 = new THREE.Matrix4();
  // 给一列建刚体 + 列内点约束。返回 { bones, bodies, anchor }
  function buildColumn(world, colBones, group, halfWByRow) {
    const colBodies = [];
    const halfs = [];

    const rootPos = new THREE.Vector3().setFromMatrixPosition(colBones[0].matrixWorld);
    const anchor = new CANNON.Body({ mass: 0, type: CANNON.Body.STATIC });
    anchor.position.set(rootPos.x, rootPos.y, rootPos.z);
    world.addBody(anchor);

    for (let i = 0; i < colBones.length; i++) {
      const bone = colBones[i];
      const pWorld = new THREE.Vector3().setFromMatrixPosition(bone.matrixWorld);
      const next = colBones[i + 1];
      // 刚体代表「骨 i → 骨 i+1 这一节」，所以中心必须放在**段中点**，不是骨点。
      //   点约束用的是 body 中心 ± halfs；位置给成骨点的话，
      //   每列顶端和 anchor 天然差半个节长（实测 2.15cm），第一帧就被猛拽一下。
      let segLen = 0.05;
      const mid = pWorld.clone();
      if (next) {
        const pNext = new THREE.Vector3().setFromMatrixPosition(next.matrixWorld);
        segLen = Math.max(0.01, Math.min(0.3, pWorld.distanceTo(pNext)));
        mid.lerp(pNext, 0.5);
      } else {
        // 末节没有下一根骨：沿用上一节的方向，往外延伸半节
        const prevB = colBones[i - 1];
        if (prevB) {
          const pPrev = new THREE.Vector3().setFromMatrixPosition(prevB.matrixWorld);
          const d = pWorld.clone().sub(pPrev);
          const L = Math.max(0.01, Math.min(0.3, d.length()));
          segLen = L;
          d.normalize();
          mid.copy(pWorld).addScaledVector(d, L * 0.5);
        }
      }
      // 不再减 overlap：减掉就等于每节都声称比实际短，约束永远对不上。
      const halfLen = Math.max(0.005, segLen / 2);
      halfs.push(halfLen);

      // 碰撞体 = 长条 Box：横向半宽 = 半厚 = clothHalfThick（8mm），沿骨方向半长 halfLen。
      //   即截面 8mm × 8mm —— 宽度等于厚度，这是约定的形状。
      //   ★ 宽片方案实测崩溃（相邻两片边缘互顶，len 0.040→0.005、vmax 8.7），已放弃。
      const body = new CANNON.Body({
        mass: settings.mass,
        shape: new CANNON.Box(new CANNON.Vec3(settings.clothHalfThick, halfLen, settings.clothHalfThick)),
        linearDamping: settings.linDamp,
        angularDamping: settings.angDamp,
        allowSleep: false,
      });
      body.material = S.matCloth;
      body.gravityScale = 1;
      body.position.set(mid.x, mid.y, mid.z);

      // 初始朝向：沿骨方向（用骨→下一骨的方向，而不是骨骼四元数，避免 bind 下的 180° 歧义）
      {
        const dInit = next
          ? new THREE.Vector3().setFromMatrixPosition(next.matrixWorld).sub(pWorld)
          : new THREE.Vector3(0, -1, 0);
        if (dInit.lengthSq() < 1e-10) dInit.set(0, -1, 0);
        dInit.normalize();
        const qInit = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dInit);
        body.quaternion.set(qInit.x, qInit.y, qInit.z, qInit.w);
      }

      // 碰撞分组：裙布 group 2，只和身体碰撞球(4)碰；同组布片之间不互碰。
      body.collisionFilterGroup = 2;
      body.collisionFilterMask = 4;
      world.addBody(body);
      colBodies.push(body);
    }

    // 列内点约束
    const colCons = [];
    for (let i = 0; i < colBodies.length; i++) {
      const prev = i === 0 ? anchor : colBodies[i - 1];
      const cur = colBodies[i];
      const c = new CANNON.PointToPointConstraint(
        prev, new CANNON.Vec3(0, i === 0 ? 0 : -halfs[i - 1], 0),
        cur, new CANNON.Vec3(0, halfs[i], 0)
      );
      // ★ 不给力上限 = 硬约束。布料沿经线方向几乎不可拉伸，
      //   有上限就是弹性膜（拉够狠就拉开，看着像保鲜膜）。
      //   之前设 linkForce 是为了"软一点、方便逐级随动"，那是错的：
      //   该软的是**弯曲**（节与节之间的角度）和**抗剪**（横向），不是抗拉。
      for (const eq of c.equations) { eq.minForce = -1e6; eq.maxForce = 1e6; }
      world.addConstraint(c);
      colCons.push(c);
    }

    return { bones: colBones, bodies: colBodies, anchor: anchor, halfs: halfs, cons: colCons };
  }

  // 身体在动（呼吸/转身/待机），裙腰必须跟着走。
  //   以前锚点是建链那一刻定死的 STATIC 刚体，只在拖拽那几秒存在所以看不出来；
  //   现在物理常驻，不跟就会"裙子留在原地、人和裙子脱开"。
  function syncAnchors() {
    for (let i = 0; i < S.cols.length; i++) {
      const col = S.cols[i];
      if (!col.anchor || !col.bones[0]) continue;
      _v3.setFromMatrixPosition(col.bones[0].matrixWorld);
      col.anchor.position.set(_v3.x, _v3.y, _v3.z);
    }
  }

  // 每帧：让第 k 节保持「相对第 k-1 节的那个弯曲角」。

  // 列与列之间的联动。
  //   ★ 不能用 DistanceConstraint：那是硬等式，间距既不能缩也不能放。
  //   裙子下垂时两侧会互相收束，硬约束不许收，只能把布顶成一圈褶/折。
  //   真实布料只抗拉不抗压（压了就起褶），所以这里记下建链时的间距，
  //   每帧只在「被拉开」时拉回，压缩方向完全不出力。
  function addCrossLinks(cols) {
    const range = Math.max(1, Math.min(6, settings.sideRange | 0));
    S.cross = [];
    const byGroup = new Map();
    for (let i = 0; i < cols.length; i++) {
      const g = cols[i].group || 'skirt';
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g).push(cols[i]);
    }
    for (const list of byGroup.values()) {
      const n = list.length;
      if (n < 2) continue;

      // 成环与否不能假设，用首尾间距判断：
      const pA = list[0].bodies[0], pB = list[1].bodies[0];
      const pL = list[n - 1].bodies[0];
      let ring = false;
      if (pA && pB && pL) {
        const dNear = Math.hypot(pB.position.x - pA.position.x, pB.position.y - pA.position.y, pB.position.z - pA.position.z);
        const dWrap = Math.hypot(pL.position.x - pA.position.x, pL.position.y - pA.position.y, pL.position.z - pA.position.z);
        ring = dNear > 1e-4 && dWrap < dNear * 1.8;
      }

      for (let k = 1; k <= range; k++) {
        // 刚度按 k² 衰减：隔一列 1/1，隔两列 1/4 —— 近邻跟得紧，远处几乎不动。
        const kk = settings.sideForce / (k * k);
        for (let ci = 0; ci < n; ci++) {
          const cj = ring ? ((ci + k) % n) : (ci + k);
          if (cj === ci || cj >= n) continue;
          const a = list[ci].bodies;
          const b = list[cj].bodies;
          const rows = Math.min(a.length, b.length);
          // 最下面几行不连横向弹簧：那是维持裙子形状的力，作用到边角上会把底边往上提
          //   （原话："边角被一个不该有的力拉起来了，这个力本身是维持裙子形状的，但太靠下了"）。
          //   底边留空，它才能自然垂下去。
          const lastRow = rows - (settings.sideSkipBottomRows | 0);
          for (let r = 0; r < lastRow; r++) {
            const A = a[r], B = b[r];
            if (!A || !B) continue;
            const rest = Math.hypot(B.position.x - A.position.x, B.position.y - A.position.y, B.position.z - A.position.z);
            if (rest < 1e-4) continue;
            // 记下这条链是哪一组、哪两列、哪一行 —— 形变最大时能直接定位
            S.cross.push({ a: A, b: B, rest: rest, k: kk,
                           g: list[ci].group || 'skirt', ci: ci, cj: cj, r: r });
          }
        }
      }
    }
    report('sphys', 'cross=' + S.cross.length + '&range=' + range +
      '&groups=' + byGroup.size + '&cols=' + cols.length);
  }

  // 列内弯曲回弹：三连点 (A,B,C) 的横向弹簧。
  //   ★ 之前试过「i 与 i+2 的弦长弹簧」—— 失败的：把一节往径向压进去 2cm，
  //     弦长只变 δ²/(2L) ≈ 0.2mm（二阶小量），力几乎为零 → 弹不回来；
  //     而一旦布被折起来，弦长骤减，弹簧就往两边猛顶（8N），
  //     1e6 的硬点约束兜不住就撕开了。
  //   ★ 现在改为直接量横向偏移：B 到直线 AC 的垂直距离 t。
  //     力方向 = 把 B 拉回直线、A/C 各受一半反作用。一阶线性，径向压进去立刻有回弹力。
  //   ★ 仍然用线性力（不用 torque），原因和点约束的局部关节偏移有关，见前注释。
  function applyBendLinks() {
    if (!S.bend || !S.bend.length) return;
    const k = settings.bendForce, cd = settings.bendDamp, cap = settings.bendMaxForce;
    for (let i = 0; i < S.bend.length; i++) {
      const t3 = S.bend[i];
      const A = t3.a.position, B = t3.b.position, C = t3.c.position;
      const ax = C.x - A.x, ay = C.y - A.y, az = C.z - A.z;
      const l2 = ax * ax + ay * ay + az * az;
      if (l2 < 1e-9) continue;
      const bx = B.x - A.x, by = B.y - A.y, bz = B.z - A.z;
      const proj = (bx * ax + by * ay + bz * az) / l2;
      // t = B 到直线 AC 的垂直偏移
      let tx = bx - ax * proj, ty = by - ay * proj, tz = bz - az * proj;
      const tm = Math.hypot(tx, ty, tz);
      if (tm < 1e-7) continue;
      tx /= tm; ty /= tm; tz /= tm;
      // 相对横向速度（B 相对 A、C 的中点）
      const vx = t3.b.velocity.x - 0.5 * (t3.a.velocity.x + t3.c.velocity.x);
      const vy = t3.b.velocity.y - 0.5 * (t3.a.velocity.y + t3.c.velocity.y);
      const vz = t3.b.velocity.z - 0.5 * (t3.a.velocity.z + t3.c.velocity.z);
      const vt = vx * tx + vy * ty + vz * tz;
      let f = -(k * tm + cd * vt);
      f = Math.max(-cap, Math.min(cap, f));
      // B 受力 f·t̂，A/C 各 -f/2·t̂（动量守恒）
      t3.b.force.x += tx * f; t3.b.force.y += ty * f; t3.b.force.z += tz * f;
      t3.a.force.x -= tx * f * 0.5; t3.a.force.y -= ty * f * 0.5; t3.a.force.z -= tz * f * 0.5;
      t3.c.force.x -= tx * f * 0.5; t3.c.force.y -= ty * f * 0.5; t3.c.force.z -= tz * f * 0.5;
    }
  }

  // 每帧施加：拉伸/压缩都出力（压缩软），外加轴向阻尼
  //   同时带轴向阻尼：光有刚度没有阻尼就是一根无限振的弹簧。
  function applyCrossLinks() {
    const cap = settings.sideMaxForce;
    const cd = settings.sideDamp;
    for (let i = 0; i < S.cross.length; i++) {
      const c = S.cross[i];
      const dx = c.b.position.x - c.a.position.x;
      const dy = c.b.position.y - c.a.position.y;
      const dz = c.b.position.z - c.a.position.z;
      const d = Math.hypot(dx, dy, dz);
      if (d < 1e-6) continue;
      const nx = dx / d, ny = dy / d, nz = dz / d;
      // 相对速度在连线方向上的分量
      const rv = (c.b.velocity.x - c.a.velocity.x) * nx +
                 (c.b.velocity.y - c.a.velocity.y) * ny +
                 (c.b.velocity.z - c.a.velocity.z) * nz;
      // 间距限制（「骨骼链间距缩放」）：
      //   拉伸方向 k；轻度压缩 0.35k；一旦压到 rest 的 sideMinRatio 以下，用 4 倍刚度硬顶住，
      //   否则相邻两列可以一路压到重合 —— 那就是两块布料互相叠穿。
      const dd = d - c.rest;
      const minD = c.rest * settings.sideMinRatio;
      const maxD = c.rest * settings.sideMaxRatio;
      let f;
      if (d > maxD) f = (d - maxD) * c.k * 4;        // 超过最大拉伸：硬顶回来
      else if (dd >= 0) f = dd * c.k;
      else if (d < minD) f = (d - minD) * c.k * 4;
      else f = dd * c.k * settings.sideCompressK;   // 抗压系数：0.35 太软，布一压就叠起来
      // 阻尼符号：n 从 a 指向 b，rv = (v_b - v_a)·n。
      //   rv > 0（正在分离）要把两者拉近 -> F_a 沿 +n；
      //   rv < 0（正在靠近）要把两者推开 -> F_a 沿 -n。
      //   所以是 +c*rv。★ 之前写成 -c*rv，等于负阻尼，越震越大，
      //   几帧后位置变 NaN，裙子整块从画面里消失。
      f += cd * rv;
      f = Math.max(-cap, Math.min(cap, f));
      c.a.force.x += nx * f; c.a.force.y += ny * f; c.a.force.z += nz * f;
      c.b.force.x -= nx * f; c.b.force.y -= ny * f; c.b.force.z -= nz * f;
    }
  }

  // 切换「被抓住的是哪一列」，不重建世界。
  //   ★ 物理是常驻的，点一下裙子不该把整个 world 重建一遍：
  //   重建会用 bone.matrixWorld 的位置（那是 bind 姿态的位置，物理从不改 bone.position），
  //   于是裙子每被点一次就被打回 bind 的弯形再重新甩直 —— 看着就是大范围折叠。
  //   返回被抓那一列里的行号，-1 表示这根骨不在任何列里（调用方再决定要不要重建）。
  function focus(grabBone) {
    if (!S.ready) return -1;
    for (let ci = 0; ci < S.cols.length; ci++) {
      const r = S.cols[ci].bones.indexOf(grabBone);
      if (r >= 0) { S.grabCol = ci; return r; }
    }
    return -1;
  }

  function begin(chainBones, opts) {
    end();
    if (!chainBones || chainBones.length < 3) return false;

    const opt = opts || {};
    // cols：所有布料列。两种形式都吃：
    //   [[骨,骨,...], ...]                        单组
    let cols = null;
    if (Array.isArray(opt.cols) && opt.cols.length) {
      cols = [];
      for (let i = 0; i < opt.cols.length; i++) {
        const c = opt.cols[i];
        if (!c) continue;
        if (Array.isArray(c)) { if (c.length >= 3) cols.push({ bones: c, group: 'skirt' }); }
        else if (c.bones && c.bones.length >= 3) cols.push({ bones: c.bones, group: c.group || 'skirt' });
      }
    }
    if (!cols || !cols.length) cols = [{ bones: chainBones.slice(), group: 'skirt' }];

    // 被抓的是哪一列：默认第 0 列；给 grabBone 就按骨找
    let grabCol = 0;
    if (opt.grabBone) {
      for (let ci = 0; ci < cols.length; ci++) {
        if (cols[ci].bones.indexOf(opt.grabBone) >= 0) { grabCol = ci; break; }
      }
    } else if (typeof opt.grabCol === 'number') {
      grabCol = Math.max(0, Math.min(cols.length - 1, opt.grabCol | 0));
    }

    const world = new CANNON.World({ gravity: new CANNON.Vec3(0, settings.gravity, 0) });
    world.broadphase = new CANNON.SAPBroadphase(world);
    world.solver.iterations = 60;   // 40 -> 60：布与布的接触需要更多迭代才收敛，少了会互相插进去
    world.quatNormalizeSkip = 0;
    world.quatNormalizeFast = false;
    world.allowSleep = false;
    // 两类接触分开配：布与布要硬（否则互相插进去），布与身体要软（否则贴腿就抖）。
    //   以前共用一套全局参数，任何一个取值都是在两者之间妥协 —— 怎么调都有一头不对。
    const matCloth = new CANNON.Material('cloth');
    const matBody = new CANNON.Material('body');
    S.matCloth = matCloth;
    S.matBody = matBody;
    // 兜底（没配到的组合）
    world.defaultContactMaterial.contactEquationStiffness = 1e6;
    world.defaultContactMaterial.contactEquationRelaxation = 4;
    world.defaultContactMaterial.friction = 0.02;
    world.defaultContactMaterial.frictionEquationStiffness = 1e6;
    world.defaultContactMaterial.frictionEquationRelaxation = 4;
    // 布 × 布：硬约束，压住穿透
    world.addContactMaterial(new CANNON.ContactMaterial(matCloth, matCloth, {
      friction: 0.02,
      contactEquationStiffness: 5e6,
      contactEquationRelaxation: 3,
      frictionEquationStiffness: 1e6,
      frictionEquationRelaxation: 4,
    }));
    // 布 × 身体碰撞球：保持软，避免"搭在腿上持续抖"
    //   ★ 2026-12-15 试过 1e4/3 软接触：没解决"打架"，反而让布能被压进碰撞球里很深
    //     （手往大腿靠拢时布被夹在手球腿球之间穿过去 → 撕裂感），已退回 1e6/4。
    world.addContactMaterial(new CANNON.ContactMaterial(matCloth, matBody, {
      friction: 0.02,
      contactEquationStiffness: 1e6,
      contactEquationRelaxation: 4,
      frictionEquationStiffness: 1e6,
      frictionEquationRelaxation: 4,
    }));
    S.rig = [];
    S.cols = [];

    // 逐行横向半宽 = 同组相邻两列该行世界距离的一半。
    //   裙摆是锥形、左右也不匀（实测每行 2.68~5.51cm），固定值必然让片的宽度与实际不符，
    //   宽了会压到隔壁列、窄了会留缝。
    const rowHalfW = cols.map(function () { return []; });
    {
      const byG = new Map();
      for (let i = 0; i < cols.length; i++) {
        const g = cols[i].group || 'skirt';
        if (!byG.has(g)) byG.set(g, []);
        byG.get(g).push(i);
      }
      const pa = new THREE.Vector3(), pb = new THREE.Vector3();
      byG.forEach(function (list) {
        for (let k = 0; k + 1 < list.length; k++) {
          const ia = list[k], ib = list[k + 1];
          const A = cols[ia].bones, B = cols[ib].bones;
          const rows = Math.min(A.length, B.length);
          for (let r = 0; r < rows; r++) {
            if (!A[r] || !B[r]) continue;
            pa.setFromMatrixPosition(A[r].matrixWorld);
            pb.setFromMatrixPosition(B[r].matrixWorld);
            const w = pa.distanceTo(pb) / 2;
            rowHalfW[ia][r] = w;
            rowHalfW[ib][r] = w;
          }
        }
      });
    }

    for (let ci = 0; ci < cols.length; ci++) {
      const col = buildColumn(world, cols[ci].bones, cols[ci].group, rowHalfW[ci]);
      col.group = cols[ci].group || 'skirt';
      S.cols.push(col);
    }

    // 诊断：初始约束误差。
    //   点约束假设「刚体中心 ± halfs」正好在相邻两节的交界处；若实际间距与此不符，
    //   第一帧求解器就会用一次冲量把它们拽到位 —— 那就是加载时裙子"翻到顶上再落下"。
    try {
      const c0 = S.cols[0];
      if (c0 && c0.bodies && c0.bodies.length > 2) {
        const bs = c0.bodies, hs = c0.halfs || [];
        let maxErr = 0, errIdx = -1;
        for (let k = 1; k < bs.length; k++) {
          const d = Math.hypot(bs[k].position.x - bs[k - 1].position.x,
                               bs[k].position.y - bs[k - 1].position.y,
                               bs[k].position.z - bs[k - 1].position.z);
          const want = (hs[k - 1] || 0) + (hs[k] || 0);
          const err = Math.abs(d - want);
          if (err > maxErr) { maxErr = err; errIdx = k; }
        }
        // anchor 与 body0 的误差（约束要求相距 halfs[0]）
        let errAnchor = 0;
        try {
          const a = c0.anchor.position, b0 = bs[0].position;
          const dA = Math.hypot(b0.x - a.x, b0.y - a.y, b0.z - a.z);
          errAnchor = Math.abs(dA - (hs[0] || 0));
        } catch (e) {}
        report('sphys', 'constraintErr max=' + (maxErr * 100).toFixed(2) + 'cm@' + errIdx +
          '&anchor=' + (errAnchor * 100).toFixed(2) + 'cm');
      }
    } catch (e) {}

    // 身体碰撞体（撑开裙子）
    addBodyColliders(world);

    // 列间联动（真正带骨骼的那种）
    addCrossLinks(S.cols);

    // 列内弯曲回弹：同一列里隔一节的两块布之间，rest 用 bind 时的弦长。
    //   和 side 弹簧（横向同排）正交：这里管的是「这一列弯了多少」，被压弯的
    //   布片靠它回到原来的弯曲角度。
    S.bend = [];
    for (const col of S.cols) {
      const bs = col.bodies;
      for (let i = 1; i + 1 < bs.length; i++) {
        const A = bs[i - 1], B = bs[i], C = bs[i + 1];
        if (!A || !B || !C) continue;
        S.bend.push({ a: A, b: B, c: C });
      }
    }
    report('sphys', 'bend=' + S.bend.length);

    const allBodies = [];
    for (const c of S.cols) for (const b of c.bodies) allBodies.push(b);

    S.world = world;
    S.grabCol = grabCol;
    S.allBodies = allBodies;

    // 形状记忆：记录每个布刚体在 hips 局部坐标系里的初始位置（独立于 hips 的移动/转动）
    try {
      const hb = vrm.humanoid && vrm.humanoid.getRawBoneNode('hips');
      if (hb) {
        hb.updateWorldMatrix(true, false);
        const hp = new THREE.Vector3().setFromMatrixPosition(hb.matrixWorld);
        const hq = new THREE.Quaternion(); hb.getWorldQuaternion(hq);
        const iq = hq.clone().invert();
        for (const b of allBodies) {
          b.__restHips = new THREE.Vector3(b.position.x, b.position.y, b.position.z).sub(hp).applyQuaternion(iq);
        }
      }
    } catch (e) {}

    //   ★ 目的是消掉"加载时抛那一下"：抛出发生在第一次 step，
    //   重力从 0 渐增到正常值 —— 突然满重力等于给每个刚体一记冲量，
    //   渐增就没有这个起跳。
    try {
      const WARM = Math.max(0, settings.warmupSteps | 0);
      if (WARM > 0) {
        const wdt = 1 / 120;
        const wt0 = performance.now();
        for (let k = 0; k < WARM; k++) {
          const g = (k + 1) / WARM;
          for (let bi = 0; bi < allBodies.length; bi++) {
            const bb = allBodies[bi];
            bb.gravityScale = g;
          }
          world.step(wdt, wdt, 1);
        }
        for (let bi = 0; bi < allBodies.length; bi++) {
          const bb = allBodies[bi];
          bb.gravityScale = 1;
        }
        // 测：预热后每节的链方向与"竖直向下"差了多少、有没有翻上去（dir.y > 0）
        let upN = 0, minDy = 1, sumDy = 0, cnt = 0;
        for (let ci = 0; ci < S.cols.length; ci++) {
          const bs = S.cols[ci].bodies;
          for (let i = 0; i + 1 < bs.length; i++) {
            const a = bs[i].position, b2 = bs[i + 1].position;
            const dy = b2.y - a.y;
            const dl = Math.hypot(b2.x - a.x, dy, b2.z - a.z) || 1;
            const ny = dy / dl;
            if (ny > 0) upN++;
            if (ny < minDy) minDy = ny;
            sumDy += ny;
            cnt++;
          }
        }
        // 测：每列首末刚体的高度差（负值说明布是垂下来的，正值说明翻上去了）
        let maxRise = -1e9, minDrop = 1e9;
        for (let ci = 0; ci < S.cols.length; ci++) {
          const bs = S.cols[ci].bodies;
          if (bs.length < 2) continue;
          const rise = bs[0].position.y - bs[bs.length - 1].position.y;
          if (rise > maxRise) maxRise = rise;
          if (rise < minDrop) minDrop = rise;
        }
        report('sphys', 'warm=' + WARM + '&wms=' + Math.round(performance.now() - wt0) +
          '&upN=' + upN + '/' + cnt +
          '&dyAvg=' + (sumDy / Math.max(1, cnt)).toFixed(2) + '&dyMin=' + minDy.toFixed(2) +
          '&dropMax=' + (maxRise * 100).toFixed(1) + '&dropMin=' + (minDrop * 100).toFixed(1) +
          '&bindVsPhys=' + (function () {
            // bind 姿态（骨骼位置算的方向）与物理姿态（刚体位置算的方向）的夹角
            let sum = 0, n2 = 0, mx = 0;
            for (let ci = 0; ci < S.cols.length; ci++) {
              const bs = S.cols[ci].bodies, bn = S.cols[ci].bones;
              if (!bs || !bn) continue;
              for (let i = 0; i + 1 < Math.min(bs.length, bn.length); i++) {
                const a = bs[i].position, b2 = bs[i + 1].position;
                let dx = b2.x - a.x, dy2 = b2.y - a.y, dz = b2.z - a.z;
                const l1 = Math.hypot(dx, dy2, dz) || 1;
                dx /= l1; dy2 /= l1; dz /= l1;
                const pa = bn[i].getWorldPosition(new THREE.Vector3());
                const pb3 = bn[i + 1].getWorldPosition(new THREE.Vector3());
                let ex = pb3.x - pa.x, ey = pb3.y - pa.y, ez = pb3.z - pa.z;
                const l2 = Math.hypot(ex, ey, ez) || 1;
                ex /= l2; ey /= l2; ez /= l2;
                const dot = Math.max(-1, Math.min(1, dx * ex + dy2 * ey + dz * ez));
                const ang = Math.acos(dot) * 180 / Math.PI;
                sum += ang; n2++;
                if (ang > mx) mx = ang;
              }
            }
            return (n2 ? (sum / n2).toFixed(1) : 'na') + '/' + mx.toFixed(1);
          })());
      }
    } catch (e) {
      report('sphys', 'warmErr=' + encodeURIComponent((e && e.message) || e));
    }

    S.ready = true;
    S.settled = false;
    S.__stillN = 0;
    S.dragIdx = -1;
    S.dragTarget = null;
    S.grabOffset = null;
    report('sphys', 'begin col=' + grabCol + '/' + S.cols.length +
      '&rows=' + (S.cols[grabCol] ? S.cols[grabCol].bones.length : 0) +
      '&n=' + (S.cols[grabCol] ? S.cols[grabCol].bodies.length : 0) +
      '&bodies=' + world.bodies.length +
      '&constraints=' + world.constraints.length +
      '&rc=' + S.cols.map(function (c) { return c.bodies.length; }).join('.'));
    return true;
  }


  // 身体碰撞体：直接把 VRM 自带的那套 spring 碰撞体搬过来。
  //   ★ 以前是我自己手搓的「髋 + 四条腿」，只有 5 处，手臂、胸、头全都没有 ——
  //     所以拖手臂穿过裙子时物理里没有任何东西推它，头发（用模型自带的 collider）
  //     和裙子（用我手搓的）看到的碰撞世界根本不是同一个。
  //   现在两者共用同一套 collider，拖哪个部位都会同时影响头发和裙子。
  //   每个 collider 可能是 capsule，这里按 4 个球采样，逐球跟随它自己的 matrixWorld。
  function addBodyColliders(world) {
    const sm = vrm.springBoneManager;
    const groups = (sm && sm.colliderGroups) || [];
    const seen = new Set();
    // 手部碰撞球单独缩一圈：VRM 自带的是给头发用的，比手大（半径 0.034/0.040）；
    //   裙布刚体又是细棍，一碰就被顶得很远。手臂那段不能缩（缩了手臂穿裙），只缩手。
    const handBones = (function () {
      try {
        const h = vrm.humanoid;
        return [h && h.getRawBoneNode('leftHand'), h && h.getRawBoneNode('rightHand')].filter(Boolean);
      } catch (e) { return []; }
    })();
    const handScale = settings.handColliderScale;
    for (let gi = 0; gi < groups.length; gi++) {
      const cols2 = (groups[gi] && groups[gi].colliders) || [];
      for (let ci = 0; ci < cols2.length; ci++) {
        const col = cols2[ci];
        if (!col || seen.has(col)) continue;
        seen.add(col);
        const sh = col.shape;
        if (!sh || !(sh.radius > 0)) continue;
        const isHand = handBones.indexOf(col.parent) >= 0 || /Hand|^[左右]手/i.test((col.parent && col.parent.name) || '');
        // 手：直接用固定半径 handColliderRadius（默认 0.02 = 2cm），不按原半径比例缩
        const radius = isHand ? (settings.handColliderRadius > 0 ? settings.handColliderRadius : sh.radius * handScale) : sh.radius;
        const samples = [];
        if (sh.type === 'capsule' && sh.tail && sh.offset) {
          const NS = 4;
          for (let k = 0; k < NS; k++) {
            const t = k / (NS - 1);
            samples.push(new THREE.Vector3().lerpVectors(sh.offset, sh.tail, t));
          }
        } else if (sh.offset) {
          samples.push(new THREE.Vector3().copy(sh.offset));
        } else continue;

        for (let si = 0; si < samples.length; si++) {
          const b = new CANNON.Body({ mass: 0, type: CANNON.Body.STATIC });
          b.addShape(new CANNON.Sphere(radius));
          b.material = S.matBody;
          b.collisionFilterGroup = 4;
          b.collisionFilterMask = 2;
          world.addBody(b);
          S.rig.push({ b: b, col: col, local: samples[si] });
        }
      }
    }
    report('sphys', 'rig=' + S.rig.length + '&colliders=' + seen.size);
  }


  function step(dt) {
    if (!S.ready) return;
    // 自愈：拖拽期把重力设成 0 之后，如果 pointerup 没走到（指针移出窗口、
    //   拖拽被打断），重力会永久停在 0 —— 布就飘着乱抖。这里兜住：
    //   只要当前没有拖拽、又还留着"重力已清零"的标记，就恢复一次。
    if (S.dragIdx < 0 && S.gravityZeroed) restoreIdleBodies();
    // 物理固定步长：不能直接用帧间隔 dt。
//   2026-12-14 定位：原来 fixed = clamp(dt, 1/240, 1/30)，240fps 时 4.2ms、120fps 时 8.3ms。
//   步长翻倍后 cannon 的接触求解不稳，裙子被碰撞体一顶就来回荡、停不下来
//   （实测 vmax 5~9 m/s、xmax 8~16cm；固定成 1/240 后 vmax=0、xmax=1.4cm）。
//   改成固定步长 + 累加器：物理与帧率解耦，高帧率多跑几步、低帧率少跑几步。
const H = 1 / 240;

    // 骨骼矩阵先刷一遍，碰撞体才能拿到本帧的真实位置
    //   （collider 是挂在骨上的 Object3D，matrixWorld 不刷新就还是上一帧的）
    try { vrm.scene.updateMatrixWorld(true); } catch (e) {}
    for (let i = 0; i < S.rig.length; i++) {
      const r = S.rig[i];
      if (!r.col) continue;
      // VRM 自带 collider：世界位置 = matrixWorld × shape.offset
      _v3.copy(r.local).applyMatrix4(r.col.matrixWorld);
      r.b.position.set(_v3.x, _v3.y, _v3.z);
    }
    syncAnchors();
    applyDragForce();
    applyShapeMemory();
    applyCrossLinks();
    applyBendLinks();

    // 每帧把布片的朝向按链方向强制写入（fixedRotation 之后求解器不会改它）。
    //   Y = 骨方向；X = 切向（绕身体）；Z = X×Y = 曲面法线。
    //   这样片永远贴合布料走向：宽边沿横向铺开（无缝可穿），厚度朝法线（不显胖），
    //   而且不会像自由旋转那样把边缘横着扫进别的布。
    if (settings.clothForceOrient) {
      let hp = null;
      try {
        const hb = vrm.humanoid && vrm.humanoid.getRawBoneNode('hips');
        if (hb) hp = hb.getWorldPosition(_v4);
      } catch (e) {}
      for (let ci = 0; ci < S.cols.length; ci++) {
        const bs = S.cols[ci].bodies;
        for (let i = 0; i < bs.length; i++) {
          const b = bs[i];
          const nb = bs[i + 1];
          let dx, dy, dz;
          if (nb) {
            dx = nb.position.x - b.position.x;
            dy = nb.position.y - b.position.y;
            dz = nb.position.z - b.position.z;
          } else if (i > 0) {
            const pb2 = bs[i - 1];
            dx = b.position.x - pb2.position.x;
            dy = b.position.y - pb2.position.y;
            dz = b.position.z - pb2.position.z;
          } else { dx = 0; dy = -1; dz = 0; }
          let yl = Math.hypot(dx, dy, dz);
          if (yl < 1e-9) { dx = 0; dy = -1; dz = 0; yl = 1; }
          dx /= yl; dy /= yl; dz /= yl;

          // 径向（从身体指向这块布），用来取切向
          let rx = 0, rz = 1;
          if (hp) { rx = b.position.x - hp.x; rz = b.position.z - hp.z; }
          // X = Y × R  （切向）
          let xx = dy * rz - dz * 0, xy2 = dz * rx - dx * rz, xz2 = dx * 0 - dy * rx;
          let xl = Math.hypot(xx, xy2, xz2);
          if (xl < 1e-6) { xx = 1; xy2 = 0; xz2 = 0; xl = 1; }
          xx /= xl; xy2 /= xl; xz2 /= xl;
          // Z = X × Y  （法线）
          const zx2 = xy2 * dz - xz2 * dy;
          const zy2 = xz2 * dx - xx * dz;
          const zz2 = xx * dy - xy2 * dx;
          const zl2 = Math.hypot(zx2, zy2, zz2) || 1;

          _m4.set(xx, dx, zx2 / zl2, 0,
                  xy2, dy, zy2 / zl2, 0,
                  xz2, dz, zz2 / zl2, 0,
                  0, 0, 0, 1);
          _q.setFromRotationMatrix(_m4);
          b.quaternion.set(_q.x, _q.y, _q.z, _q.w);
          b.angularVelocity.set(0, 0, 0);
        }
      }
    }

    const t0 = DBG ? performance.now() : 0;
    // 固定步长累加器：每帧补跑 0~3 步，单帧最多补 3 步避免卡顿雪崩
    S.acc = (S.acc || 0) + Math.min(dt, 0.1);
    let __accN = 0;
    while (S.acc >= H && __accN < 3) {
      S.world.step(H);
      S.acc -= H;
      __accN++;
    }
    if (S.acc > H * 6) S.acc = H * 6;   // 长时间卡顿后不要一次补齐

    // 自动落定：全体布体速度连续 autoSettleFrames 步低于 autoSettleV 才记参考（settleRest）。
    //   固定 3 秒不够：实测 3 秒时布还在往下沉（settleRest 后还落了 7cm 才停）。
    try {
      if (!S.settled) {
        let _vm = 0;
        for (let i = 0; i < S.allBodies.length; i++) {
          const vb = S.allBodies[i].velocity;
          const vv = Math.hypot(vb.x, vb.y, vb.z);
          if (vv > _vm) _vm = vv;
        }
        if (_vm < settings.autoSettleV) {
          S.__stillN = (S.__stillN || 0) + 1;
          if (S.__stillN >= settings.autoSettleFrames) {
            S.settled = true;
            report('sphys', 'autoSettle vmax=' + _vm.toFixed(3) + '&frames=' + S.__stillN);
            settleRest();
          }
        } else {
          S.__stillN = 0;
        }
        // 兜底（2026-12-15）：抖动一直过不了 autoSettleV 门槛时，开播 4 秒后强制按当前状态落定，
        //   否则 settleRest 永不执行 → restW 不记 → 昨晚修好的回弹失效
        S.__bornAt = S.__bornAt || performance.now();
        if (!S.settled && performance.now() - S.__bornAt > 4000) {
          S.settled = true;
          report('sphys', 'autoSettleFallback age=' + ((performance.now() - S.__bornAt) / 1000).toFixed(1) + '&vmax=' + _vm.toFixed(3));
          settleRest();
        }
      }
    } catch (e) {}

    // 自动诊断（临时）：约每 120 次 step 往 telemetry 写一行，记录「离落定参考最远的
    //   布片是哪块、偏了多少、它身上现在有哪些接触对象」。
    //   读法：telemetry.log 里的 t=sphys  diag d=…  n1=…  nc=…  c=…
    try {
      S.__dgN = (S.__dgN || 0) + 1;
      if (S.__dgN % 120 === 0) {
        const d = diag();
        if (d && d.worst) {
          report('sphys', 'diag d=' + d.maxDisp + '&n1=' + d.dispOver1cm + '&nc=' + d.worst.contactCount +
            '&ang=' + (d.boneAngleMax != null ? d.boneAngleMax : 'na') + '&ov=' + (d.boneAngleOver20 != null ? d.boneAngleOver20 : 'na') +
            '&wb=' + encodeURIComponent(d.boneWorst || '') +
            '&c=' + d.worst.contacts.slice(0, 5).join(',') +
            (d.col12 ? '&c12=' + encodeURIComponent(d.col12) : '') +
            '&wqd=' + (S.__wqd12 != null ? S.__wqd12.toFixed(1) : 'na') +
            '&wang=' + (S.__wAng12 != null ? S.__wAng12.toFixed(1) : 'na'));
          S.__wqd12 = 0;
          S.__wAng12 = 0;
        }
      }
    } catch (e) {}

    if (DBG && ++dbgN % 30 === 0) {
      // 一行诊断：求解耗时、接触数、裙链长度（被拉长/压塌都会看出来）
      let len = 0;
      const c0 = S.cols[0];
      if (c0 && c0.bodies.length > 1) {
        const a = c0.bodies[0].position, b = c0.bodies[c0.bodies.length - 1].position;
        len = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
      }
      // lag = 被拖刚体离目标还有多远。为 0 说明是硬贴（拖拽过硬），
      //   有几毫米到一厘米的滞后才是"追着走"的软性手感。
      let lag = -1;
      if (S.dragIdx >= 0 && S.dragTarget) {
        const cb = S.cols[S.grabCol] && S.cols[S.grabCol].bodies[S.dragIdx];
        if (cb) {
          lag = Math.hypot(S.dragTarget.x - cb.position.x,
                           S.dragTarget.y - cb.position.y,
                           S.dragTarget.z - cb.position.z);
        }
      }
      var __grp = {};
      for (var ci2 = 0; ci2 < S.world.contacts.length; ci2++) {
        var ct2 = S.world.contacts[ci2];
        var ga = ct2.bi ? ct2.bi.collisionFilterGroup : -1;
        var gb = ct2.bj ? ct2.bj.collisionFilterGroup : -1;
        var key = Math.min(ga, gb) + 'x' + Math.max(ga, gb);
        __grp[key] = (__grp[key] || 0) + 1;
      }
      var __gstr = Object.keys(__grp).map(function (k) { return k + ':' + __grp[k]; }).join(' ');
      // 抖动度量：把所有刚体速度的均方根和最大值报出来。
      //   静止的布应该接近 0；持续有值就是抖，而且能看出抖的强度。
      var __v2 = 0, __vmax = 0, __n = 0;
      for (var vi = 0; vi < S.allBodies.length; vi++) {
        var vb = S.allBodies[vi].velocity;
        var sp = Math.hypot(vb.x, vb.y, vb.z);
        __v2 += sp * sp;
        if (sp > __vmax) __vmax = sp;
        __n++;
      }
      var __rms = __n ? Math.sqrt(__v2 / __n) : 0;

      // 找出跑得最偏的裙布刚体：离身体轴半径最大的那个（裙摆被拉出尖角会这样）
      var __far = '', __farR = 0;
      try {
        var __hip = null;
        try {
          var __hb = vrm.humanoid && vrm.humanoid.getRawBoneNode('hips');
          if (__hb) __hip = __hb.getWorldPosition(new THREE.Vector3());
        } catch (e) {}
        if (__hip) {
          for (var fci = 0; fci < S.cols.length; fci++) {
            var fbs = S.cols[fci].bodies;
            for (var fi = 0; fi < fbs.length; fi++) {
              var fp = fbs[fi].position;
              var fr = Math.hypot(fp.x - __hip.x, fp.z - __hip.z);
              if (fr > __farR) { __farR = fr; __far = 'c' + fci + 'r' + fi; }
            }
          }
        }
      } catch (e) {}

      // 列间弹簧的形变量：布被拧/被绞住时，横向距离会明显偏离建链时的静止长度。
      var __cMax = 0, __cRms = 0, __cn = 0;
      for (var ck = 0; ck < S.cross.length; ck++) {
        var cc = S.cross[ck];
        var ddx = cc.b.position.x - cc.a.position.x;
        var ddy = cc.b.position.y - cc.a.position.y;
        var ddz = cc.b.position.z - cc.a.position.z;
        var dd = Math.hypot(ddx, ddy, ddz);
        var ee = Math.abs(dd - cc.rest);
        if (ee > __cMax) __cMax = ee;
        __cRms += ee * ee;
        __cn++;
      }
      __cRms = __cn ? Math.sqrt(__cRms / __cn) : 0;
      // 定位形变最大的那一条：报出组/列/行和它的 rest 与实际距离
      var __worst = '';
      if (__cMax > 0.02) {
        for (var wk = 0; wk < S.cross.length; wk++) {
          var wc = S.cross[wk];
          var wx = wc.b.position.x - wc.a.position.x;
          var wy = wc.b.position.y - wc.a.position.y;
          var wz = wc.b.position.z - wc.a.position.z;
          var wd = Math.hypot(wx, wy, wz);
          if (Math.abs(wd - wc.rest) >= __cMax - 1e-6) {
            __worst = '&worst=' + wc.g + ':' + wc.ci + '-' + wc.cj + '_r' + wc.r +
                      '_rest' + (wc.rest * 100).toFixed(1) + '_now' + (wd * 100).toFixed(1);
            break;
          }
        }
      }

      // 骨骼朝向的每帧角速度：位置只抖 0.1mm 的话，骨骼却可能抖好几度
      //   —— 朝向是从「相邻刚体位置差」算的，位置误差会被放大成角度。
      var __dq = 0;
      try {
        /* dq 采样已移到骨骼写回之后 */
      } catch (e) {}
      report('sphys', 'ms=' + (performance.now() - t0).toFixed(2) +
        '&contacts=' + S.world.contacts.length +
        '&lag=' + (lag < 0 ? 'na' : (lag * 100).toFixed(2)) +
        '&len=' + len.toFixed(3) +
        '&vmax=' + __vmax.toFixed(3) + '&vrms=' + __rms.toFixed(3) +
        '&dq=' + __dq.toFixed(2) + '&xmax=' + (__cMax*100).toFixed(1) + '&xrms=' + (__cRms*100).toFixed(1) + __worst +
        '&grp=' + __gstr + '&drag=' + S.dragIdx);
    }

    try { vrm.scene.updateMatrixWorld(true); } catch (e) {}

    const pq = new THREE.Quaternion();
    for (const col of S.cols) {
      const bodies = col.bodies;
      const bones = col.bones;
      for (let i = 0; i < bodies.length; i++) {
        const body = bodies[i];
        const bone = bones[i];
        if (!bone) continue;

        // 最后一节（最下面那排，荷叶边/花边）不按链方向硬转：
        //   它的 bind 朝向本来就是往外翻的（R13 的 local Y 跟上面 13 节差很多），
        //   以前被对齐成「上一节的方向」后实测转了 40°~164°（R13 平均 72°），
        //   花边被扭过去、背面壳（描边）翻到正面 → 下摆一片黑块。
        //   这一节保留 bind 的局部朝向，跟着 R12 走就行。
        if (i === bodies.length - 1) {
          bone.updateMatrix();
          if (bone.parent) bone.matrixWorld.multiplyMatrices(bone.parent.matrixWorld, bone.matrix);
          else bone.matrixWorld.copy(bone.matrix);
          continue;
        }

        // 位置驱动：骨 i 指向 body[i+1] 的位置（末节沿用上一节方向）
        const nb = bodies[i + 1];
        let dir;
        if (nb) {
          dir = new THREE.Vector3(nb.position.x - body.position.x, nb.position.y - body.position.y, nb.position.z - body.position.z);
        } else {
          const pb = bodies[i - 1];
          dir = pb
            ? new THREE.Vector3(body.position.x - pb.position.x, body.position.y - pb.position.y, body.position.z - pb.position.z)
            : new THREE.Vector3(0, -1, 0);
        }
        if (dir.lengthSq() < 1e-10) dir.set(0, -1, 0);
        dir.normalize();

        // 朝向：用「骨骼当前朝向 → 目标方向」的增量旋转，不用 setFromUnitVectors(Y, dir)。
        //   ★ setFromUnitVectors 在两个向量接近反平行（180°）时旋转轴是不确定的：
        //     bind 姿态下裙骨方向正好是 (0,-1,0)，与局部 +Y 反向 ——
        //     第一帧每节都会拿到一个"绕随机轴转 180°"的四元数，整片布瞬间翻过去再落下。
        //   增量旋转没有这个奇点：先取当前世界四元数、把它的 Y 轴旋到 dir，再转回局部。
        let newW;
        const restW = bone.__restWQ;
        if (restW) {
          // 以「落定时的世界朝向」为基准：只把它的 Y 轴旋到 dir，绕骨轴的 roll 回基准。
          //   之前用「当前朝向 → dir」的增量写法，扭转（roll）会一直保留，
          //   方向回来时朝向回不去（实测 ang 卡在 74°）。
          const restY = new THREE.Vector3(0, 1, 0).applyQuaternion(restW);
          let qD;
          if (restY.dot(dir) < -0.9999) {
            // 180° 反向：setFromUnitVectors 轴不定，固定用基准朝向的 X 轴
            const ax = new THREE.Vector3(1, 0, 0).applyQuaternion(restW).normalize();
            qD = new THREE.Quaternion().setFromAxisAngle(ax, Math.PI);
          } else {
            qD = new THREE.Quaternion().setFromUnitVectors(restY, dir);
          }
          newW = qD.multiply(restW);
          // 写回点实测的 qD 角（C12 列，逐帧取最大）：与 diag 的 qd 对照
          if (col === S.cols[12]) {
            const _qdd = restY.angleTo(dir) * 180 / Math.PI;
            if (_qdd > (S.__wqd12 || 0)) S.__wqd12 = _qdd;
          }
        } else {
          // 还没落定参考（settleRest 之前）：沿用原来的增量写法
          const curW = new THREE.Quaternion();
          bone.getWorldQuaternion(curW);
          const curY = new THREE.Vector3(0, 1, 0).applyQuaternion(curW);
          const qD = new THREE.Quaternion().setFromUnitVectors(curY, dir);
          newW = qD.multiply(curW);
        }
        if (bone.parent) {
          bone.parent.getWorldQuaternion(pq);
          newW.premultiply(pq.clone().invert());
        }
        // 姿态过渡：预热在一帧内同步跑完，骨骼这期间停在 bind，
        //   预热结束就要从 bind 转到物理姿态，两者最大差 42° —— 那一下就是"抛"。
        //   ★ 用「每帧最大转角」限速，不用时间权重：加载后只有 4~10 fps，
        //     0.45 秒的过渡会被压成 4 帧、每帧跳 10°，照样看得见。
        //     限速与帧率无关；正常运行时每帧转角远小于上限，不引入延迟。
        if (restW) {
          // 实验 E1（单变量）：restW 分支不限速，直接 copy(newW)。
          //   与上一版（45°/帧）唯一差别就是这里；handColliderRadius 保持 0.04 不变。
          bone.quaternion.copy(newW);
        } else {
          const maxDeg = settings.poseMaxDegPerFrame > 0 ? settings.poseMaxDegPerFrame : 6;
          const angDeg = bone.quaternion.angleTo(newW) * 180 / Math.PI;
          if (angDeg > maxDeg) {
            bone.quaternion.slerp(newW, maxDeg / angDeg);
          } else {
            bone.quaternion.copy(newW);
          }
        }

        // three-vrm 的 spring 只写自己那一格：matrixWorld = parent.matrixWorld × matrix。
        //   这里也照做，绝不能 updateMatrixWorld(true)（会递归重算子级，
        //   而子级在同一循环里也要写，整条链会吃到上一帧的父矩阵）。
        bone.updateMatrix();
        if (bone.parent) bone.matrixWorld.multiplyMatrices(bone.parent.matrixWorld, bone.matrix);
        else bone.matrixWorld.copy(bone.matrix);
        // 写回之后立刻量一次：骨的世界朝向 与 restW 的夹角（C12 列取最大）
        if (col === S.cols[12] && bone.__restWQ) {
          try {
            const _tw = bone.getWorldQuaternion(new THREE.Quaternion());
            const _wa = _tw.angleTo(bone.__restWQ) * 180 / Math.PI;
            if (_wa > (S.__wAng12 || 0)) S.__wAng12 = _wa;
          } catch (e) {}
        }
      }
      
    }
  }

  function setDrag(idx, worldPos) {
    if (!S.ready) return;
    S.dragCalls = (S.dragCalls || 0) + 1;
    const col = S.cols[S.grabCol];
    if (!col) return;
    const body = col.bodies[idx];
    if (!body) return;

    if (S.dragIdx < 0) {
      for (const b of S.allBodies) {
        b.linearDamping = settings.linDampDrag;
        b.angularDamping = settings.angDampDrag;
        b.gravityScale = 0;
        b.wakeUp();
      }
      S.gravityZeroed = true;   // 记下来，step 里自愈
    }
    if (S.grabOffset == null) {
      S.grabOffset = {
        x: worldPos.x - body.position.x,
        y: worldPos.y - body.position.y,
        z: worldPos.z - body.position.z,
      };
    }
    S.dragIdx = idx;
    S.dragTarget = {
      x: worldPos.x - S.grabOffset.x,
      y: worldPos.y - S.grabOffset.y,
      z: worldPos.z - S.grabOffset.z,
    };
    if (body.sleepState !== 0) body.wakeUp();
  }

  // 拖拽：施加**弹簧力**，不是直接设速度。
  //   ★ 2026-12-13 晚：原来 body.velocity.set(...) 每帧强行写速度，
  //   求解器在同一个 step 里就要拿约束把速度修正回去 —— 力矩全被吃掉，
  //   实测拖 12 步裙摆只走 1.5cm，看起来就是"根本拖不动、也不带动邻列"。
  //   改成力之后，拖拽和约束在同一个方程里竞争，位移才能真的传出去。
  // 形状记忆：把每个布刚体拉回 hips 局部坐标里的初始位置。
  //   ★ 只在没在拖布的时候生效（拖布本身有拖拽力，别跟它抢）；拖四肢/拂裙子时全程生效 → 手一过就回弹。
  function applyShapeMemory() {
    if (!(settings.shapeForce > 0)) return;
    if (S.dragIdx >= 0) return;
    const k = settings.shapeForce, cd = settings.shapeDamp, cap = settings.shapeMaxForce;
    let hp = null, hq = null;
    try {
      const hb = vrm.humanoid && vrm.humanoid.getRawBoneNode('hips');
      if (hb) {
        hb.updateWorldMatrix(true, false);
        hp = new THREE.Vector3().setFromMatrixPosition(hb.matrixWorld);
        hq = new THREE.Quaternion(); hb.getWorldQuaternion(hq);
      }
    } catch (e) {}
    if (!hp || !hq) return;
    for (let i = 0; i < S.allBodies.length; i++) {
      const b = S.allBodies[i];
      const r = b.__restHips;
      if (!r) continue;
      _v3.copy(r).applyQuaternion(hq).add(hp);
      let fx = (_v3.x - b.position.x) * k - b.velocity.x * cd;
      let fy = (_v3.y - b.position.y) * k - b.velocity.y * cd;
      let fz = (_v3.z - b.position.z) * k - b.velocity.z * cd;
      const fm = Math.hypot(fx, fy, fz);
      if (fm > cap) { const sc2 = cap / fm; fx *= sc2; fy *= sc2; fz *= sc2; }
      b.force.x += fx; b.force.y += fy; b.force.z += fz;
    }
  }

  function applyDragForce() {
    if (S.dragIdx < 0 || !S.dragTarget) return;
    const col = S.cols[S.grabCol];
    if (!col) return;
    const body = col.bodies[S.dragIdx];
    if (!body) return;
    const dx = S.dragTarget.x - body.position.x;
    const dy = S.dragTarget.y - body.position.y;
    const dz = S.dragTarget.z - body.position.z;
    // 弹簧 + 阻尼。只有弹簧（k 大）等于把光标硬贴到刚体上 —— 拖起来是"硬"的。
    //   刚度小 + 阻尼足，才有"追着走、松手有余势"的软性手感。
    const k = settings.follow;
    const c = settings.dragDamp;
    let fx = dx * k - body.velocity.x * c;
    let fy = dy * k - body.velocity.y * c;
    let fz = dz * k - body.velocity.z * c;
    const f = Math.hypot(fx, fy, fz);
    if (f > settings.maxForce) {
      const s = settings.maxForce / f;
      fx *= s; fy *= s; fz *= s;
    }
    body.force.x += fx;
    body.force.y += fy;
    body.force.z += fz;
    if (body.sleepState !== 0) body.wakeUp();
  }

  // 从"拖拽档"恢复阻尼和重力（幂等，可以随便多调）
  function restoreIdleBodies() {
    for (const b of S.allBodies) {
      b.linearDamping = settings.linDamp;
      b.angularDamping = settings.angDamp;
      b.gravityScale = 1;
    }
    S.gravityZeroed = false;
  }

  function release() {
    if (!S.ready) return;
    S.dragIdx = -1;
    S.dragTarget = null;
    S.grabOffset = null;
    restoreIdleBodies();
  }

  function end() {
    S.ready = false;
    S.world = null;
    S.cols = [];
    S.cross = [];
    S.bend = [];
    S.allBodies = [];
    S.rig = [];
    S.dragIdx = -1;
    S.dragTarget = null;
    S.grabOffset = null;
  }

  // 诊断：找出离「形状记忆原位」最远的布片，看它被什么挡住/被什么力拉着。
  //   用法：控制台里 __skirtDiag()；返回最大偏移、形状弹簧力、它身上的接触对象。
  function diag() {
    if (!S.ready) return null;
    const out = { shapeForce: settings.shapeForce, worst: null, dispOver1cm: 0, maxDisp: 0 };
    let hp = null, hq = null;
    try {
      const hb = vrm.humanoid && vrm.humanoid.getRawBoneNode('hips');
      if (hb) {
        hb.updateWorldMatrix(true, false);
        hp = new THREE.Vector3().setFromMatrixPosition(hb.matrixWorld);
        hq = new THREE.Quaternion(); hb.getWorldQuaternion(hq);
      }
    } catch (e) {}
    if (!hp || !hq) return out;
    // 骨骼朝向偏差（相对 settleRest 快照）：位置回来了不代表朝向回来了
    try {
      let maxAng = 0, over20 = 0, worstBone = '';
      if (S.__restBoneQ) {
        for (const it of S.__restBoneQ) {
          const q2 = it.b.getWorldQuaternion(new THREE.Quaternion());
          const ang = it.q.angleTo(q2) * 180 / Math.PI;
          if (ang > 20) over20++;
          if (ang > maxAng) { maxAng = ang; worstBone = it.b.name || '?'; }
        }
      }
      out.boneAngleMax = +maxAng.toFixed(1);
      out.boneAngleOver20 = over20;
      out.boneWorst = worstBone;
    } catch (e) {}

    // C12 列逐节：相对落定参考的位置偏移(mm) / 朝向偏差(deg)。
    //   格式 "0:12/33,1:5/2,..."（行号:mm/deg）
    try {
      const col = S.cols[12];
      if (col) {
        const arr = [];
        for (let i = 0; i < col.bodies.length; i++) {
          const b = col.bodies[i];
          let dd = 0;
          const r = b.__restHips;
          if (r) {
            _v3.copy(r).applyQuaternion(hq).add(hp);
            dd = Math.hypot(_v3.x - b.position.x, _v3.y - b.position.y, _v3.z - b.position.z);
          }
          const bn = col.bones[i];
          let aa = 0;
          if (bn && bn.__restWQ) {
            aa = bn.getWorldQuaternion(new THREE.Quaternion()).angleTo(bn.__restWQ) * 180 / Math.PI;
          }
          let qd = 0;
          try {
            if (bn && bn.__restWQ && i < col.bodies.length - 1) {
              const ry = new THREE.Vector3(0, 1, 0).applyQuaternion(bn.__restWQ);
              const i2 = i + 1 < col.bodies.length ? i + 1 : i - 1;
              let dv;
              if (i2 >= 0) {
                const dx = col.bodies[i2].position.x - b.position.x;
                const dy = col.bodies[i2].position.y - b.position.y;
                const dz = col.bodies[i2].position.z - b.position.z;
                dv = new THREE.Vector3(dx, dy, dz).normalize();
                if (i2 < i) dv.negate();
              } else dv = new THREE.Vector3(0, -1, 0);
              const dot = Math.max(-1, Math.min(1, ry.dot(dv)));
              qd = Math.acos(dot) * 180 / Math.PI;
            }
          } catch (e) {}
          arr.push(i + ':' + Math.round(dd * 1000) + '/' + Math.round(aa) + '/' + Math.round(qd));
        }
        out.col12 = arr.join(',');
      }
    } catch (e) {}
    const nameOf = function (b) {
      for (let ci = 0; ci < S.cols.length; ci++) {
        const arr = S.cols[ci].bodies;
        const i = arr.indexOf(b);
        if (i >= 0) return 'cloth c' + ci + 'r' + i;
      }
      for (let k = 0; k < S.rig.length; k++) if (S.rig[k].b === b) {
        return 'rig ' + (S.rig[k].col && S.rig[k].col.parent ? S.rig[k].col.parent.name : '?');
      }
      if (b === S.world.bodies[0]) return '?';
      return 'static(g' + (b.collisionFilterGroup) + ')';
    };
    for (let i = 0; i < S.allBodies.length; i++) {
      const b = S.allBodies[i];
      const r = b.__restHips; if (!r) continue;
      _v3.copy(r).applyQuaternion(hq).add(hp);
      const d = Math.hypot(_v3.x - b.position.x, _v3.y - b.position.y, _v3.z - b.position.z);
      if (d > 0.01) out.dispOver1cm++;
      if (d > out.maxDisp) {
        out.maxDisp = d;
        // 这个刚体当前的接触对象
        const cs = [];
        for (let j = 0; j < S.world.contacts.length; j++) {
          const c = S.world.contacts[j];
          if (c.bi === b) cs.push(nameOf(c.bj));
          else if (c.bj === b) cs.push(nameOf(c.bi));
        }
        out.worst = { d: +d.toFixed(4),
                      shapePullN: +(Math.min(settings.shapeMaxForce, settings.shapeForce * d)).toFixed(2),
                      contacts: cs.slice(0, 12),
                      contactCount: cs.length,
                      pos: [b.position.x, b.position.y, b.position.z].map(function (v) { return +v.toFixed(3); }) };
      }
    }
    out.maxDisp = +out.maxDisp.toFixed(4);
    return out;
  }

  // 加载期 3 秒稳定期结束时调用：把“横向弹簧 rest 距离”和“形状记忆参考位置”
  //   从现在（重力+碰撞已经跑过 3 秒、布已落定）的状态重记一遍。
  //   之前这些参照都是在 begin() 里按 bind 位形（没跑过物理、没碰过碰撞）记的，
  //   所以弹簧的“目标形状”和碰撞下的实际平衡形态不一致，手一抚就停在折中点回不去。
  function settleRest() {
    if (!S.ready) return 0;
    let n = 0;
    for (let i = 0; i < S.cross.length; i++) {
      const c = S.cross[i];
      const dx = c.b.position.x - c.a.position.x;
      const dy = c.b.position.y - c.a.position.y;
      const dz = c.b.position.z - c.a.position.z;
      const d = Math.hypot(dx, dy, dz);
      if (d > 1e-4) { c.rest = d; n++; }
    }
    try {
      const hb = vrm.humanoid && vrm.humanoid.getRawBoneNode('hips');
      if (hb) {
        hb.updateWorldMatrix(true, false);
        const hp = new THREE.Vector3().setFromMatrixPosition(hb.matrixWorld);
        const hq = new THREE.Quaternion(); hb.getWorldQuaternion(hq);
        const iq = hq.clone().invert();
        for (const b of S.allBodies) {
          b.__restHips = new THREE.Vector3(b.position.x, b.position.y, b.position.z).sub(hp).applyQuaternion(iq);
        }
      }
    } catch (e) {}
    // 同时记下每根裙骨的“落定世界朝向”快照：位置回来看不出朝向有没有回来，
    //   朝向才是骨骼/蒙皮形变的核心。
    try {
      S.__restBoneQ = [];
      for (const col of S.cols) for (const bn of col.bones) {
        const q = bn.getWorldQuaternion(new THREE.Quaternion());
        bn.__restWQ = q;
        S.__restBoneQ.push({ b: bn, q: q });
      }
    } catch (e) {}
    report('sphys', 'settleRest cross=' + n + '&bodies=' + S.allBodies.length + '&bones=' + (S.__restBoneQ ? S.__restBoneQ.length : 0));
    return n;
  }

  return { begin, focus, step, setDrag, release, end, settings, state: S, diag, settleRest };
}

