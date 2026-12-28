// title: Maps
import { figure, subplot, geoaxes, geoplot, geoscatter, geobasemap, geostyle, geolimits, hold, title, legend } from "webgpu-plot";

// Vector tiles come from openfreemap.org (data © OpenStreetMap contributors).

// %% A route on a map
figure();
const lat = [47.0105, 47.0169, 47.0226, 47.0245, 47.0302];
const lon = [28.8638, 28.8497, 28.8353, 28.8323, 28.8246];
geoplot(lat, lon, "r-o", { LineWidth: 3 });
hold("on");
geoscatter([47.0245], [28.8323], "b", { MarkerSize: 14, MarkerFaceColor: "auto" });
title("Chișinău");
legend("route", "park");

// %% Your own colours
figure();
geobasemap("streets-dark");
geostyle({ water: "#0b4f7a", park: "#1f4d2b", roads: "#c9a227", buildings: "none" });
geolimits([48.845, 48.875], [2.32, 2.38]);
title("Paris");

// %% Built-in basemaps side by side
figure();
["roadmap", "grayscale", "toner", "midnight", "vintage", "blueprint"].forEach((name, i) => {
    subplot(2, 3, i + 1);
    geoaxes();
    geobasemap(name);
    geolimits([47.01, 47.035], [28.815, 28.86]);
    title(name);
});

// %% Styles from snazzymaps.com
figure();
["shades-of-grey", "interface", "apple-esque", "uber-2017"].forEach((name, i) => {
    subplot(2, 2, i + 1);
    geoaxes();
    geobasemap(name);
    geolimits([47.01, 47.035], [28.815, 28.86]);
    title(name);
});

// Drag to pan, wheel to zoom, double-click to reset the view.
