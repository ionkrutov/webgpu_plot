// title: Structures and waveguides
import { figure, subplot, addrect, parallelepiped, addwaveguide, addring, xlim, axis, view, title, xlabel, ylabel, zlabel } from "webgpu-plot";

// %% Boxes as in Lumerical
figure();
subplot(1, 2, 1);
addrect({ "x span": 4, "y span": 3, "z min": -1, "z max": 0, color: "#8c8c8c" });           // substrate
addrect({ "x span": 4, "y span": 0.5, "z min": 0, "z max": 0.22, color: "#d95319" });       // waveguide
addrect({ "x span": 4, "y span": 3, "z min": 0, "z max": 1, color: "#4dbeee", alpha: 0.25 }); // cladding
axis("equal");
title("addrect");
xlabel("x (um)"); ylabel("y (um)"); zlabel("z (um)");

subplot(1, 2, 2);
addrect({ "x span": 2, "y span": 0.6, "z span": 0.4, "first axis": "z", "rotation 1": 30 });
parallelepiped([-1, -1, 0.5], [1.5, 0, 0], [0.5, 1, 0], [0.3, 0.3, 0.8], { alpha: 0.5 });
axis("equal");
title("rotated and skewed");

// %% Curved waveguides: a ring resonator and an S-bend
figure();
const wg = { width: 0.5, "z min": 0, "z max": 0.22, color: "#d95319" };
addrect({ "x span": 10, "y span": 7, "z min": -0.5, "z max": 0, color: "#8c8c8c" });
addring({ y: 1, "inner radius": 1.45, "outer radius": 1.95, "z min": 0, "z max": 0.22, color: "#d95319" });
addwaveguide({ path: [[-5, -1.4], [5, -1.4]], ...wg });                      // bus
addwaveguide({ poles: [[-5, -3], [0, -3], [0, -2], [5, -2]], ...wg });       // S-bend (Bezier)
axis("tight");
axis("equal");
view(-20, 50);
title("addring and addwaveguide");
xlabel("x (um)"); ylabel("y (um)"); zlabel("z (um)");

// %% A section: xlim cuts the structure open and shows it is filled
// Camera: orbit as in Blender.
//   drag or middle-drag: orbit        Shift-drag or right-drag: pan
//   wheel or Ctrl-drag: zoom          double-click or Home: reset
//   keys 1 / 3 / 7: front / right / top (with Shift: opposite), 5: perspective on / off
// The axes box stays in place: zoom and pan change the limits, like scrolling a 2-D plot.
// Zoom in, or cut a body with xlim / ylim / zlim, to see its filled (hatched) inside.
figure();
addrect({ "x span": 4, "y span": 3, "z min": -0.5, "z max": 0, color: "#8c8c8c" });
addring({ "inner radius": 0.8, "outer radius": 1.1, "z min": 0, "z max": 0.3, color: "#d95319" });
xlim([-0.4, 2]);   // cuts the structure open
axis("equal");
title("section");
xlabel("x"); ylabel("y"); zlabel("z");
