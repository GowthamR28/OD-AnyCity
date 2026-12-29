// A pale grey basemap, so the flows are the only strong colour, on OpenFreeMap vector tiles (OpenStreetMap data).
const road = (id, classes, color, w, minzoom = 0) => ({
  id, type: "line", source: "omt", "source-layer": "transportation", minzoom,
  filter: ["in", ["get", "class"], ["literal", classes]],
  layout: { "line-cap": "round", "line-join": "round" },
  paint: { "line-color": color, "line-width": ["interpolate", ["exponential", 1.5], ["zoom"], 9, w * .35, 13, w, 17, w * 8] },
});
const label = (id, classes, size, minzoom, color) => ({
  id, type: "symbol", source: "omt", "source-layer": "place", minzoom,
  filter: ["in", ["get", "class"], ["literal", classes]],
  layout: { "text-field": ["coalesce", ["get", "name:en"], ["get", "name:latin"], ["get", "name"]], "text-font": ["Noto Sans Regular"], "text-size": size, "text-max-width": 8, "text-padding": 6 },
  paint: { "text-color": color, "text-halo-color": "#f7f8f8", "text-halo-width": 1.5 },
});

export const style = {
  version: 8,
  glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
  sources: { omt: { type: "vector", url: "https://tiles.openfreemap.org/planet" } },
  layers: [
    { id: "ground", type: "background", paint: { "background-color": "#edf0f1" } },
    { id: "green", type: "fill", source: "omt", "source-layer": "landcover", filter: ["in", ["get", "class"], ["literal", ["wood", "grass"]]], paint: { "fill-color": "#dfe8dc", "fill-opacity": .8 } },
    { id: "water", type: "fill", source: "omt", "source-layer": "water", paint: { "fill-color": "#c6d9e4" } },
    road("minor", ["minor", "service"], "#fbfcfc", .6, 12),
    road("mid", ["secondary", "tertiary"], "#fdfdfd", 1.1, 10),
    road("major-edge", ["motorway", "trunk", "primary"], "#c9cfd4", 2.6),
    road("major", ["motorway", "trunk", "primary"], "#ffffff", 1.6),
    { id: "rail", type: "line", source: "omt", "source-layer": "transportation", minzoom: 10, filter: ["==", ["get", "class"], "rail"], paint: { "line-color": "#a3acb4", "line-width": .9, "line-dasharray": [5, 3] } },
    label("suburb", ["suburb", "neighbourhood", "quarter"], 11.5, 11.5, "#5d6771"),
    label("town", ["town", "village"], 12, 9.5, "#525c66"),
    label("cityname", ["city"], 15, 4, "#262d34"),
  ],
};