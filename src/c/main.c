#include <pebble.h>

#define MAX_ROWS 40
#define MAX_MINS 3
#define MAX_OPTIONS 16
static bool s_large; // the bigger fonts and rows
#define BULLET_RADIUS (s_large ? 20 : 16)
#define POSITION_W (s_large ? 16 : 12)
#define TEXT_GAP (s_large ? 10 : 8)
#define TIMES_FONT (s_large ? FONT_KEY_GOTHIC_28_BOLD : FONT_KEY_GOTHIC_24_BOLD)
#define TIMES_Y (s_large ? -6 : -4)
#define MIN_Y (s_large ? 4 : 3)
#define DIR_FONT (s_large ? FONT_KEY_GOTHIC_24 : FONT_KEY_GOTHIC_18)
#define DIR_Y 22
#define TRAIN_ROW_HEIGHT (s_large ? 56 : 52)
#define MAX_ALERTS 15 // 3 for each of up to 5 stations
#define NUM_FILTERS 2
#define FIXED_ROWS 2 // station, then the filter summary

// Special arrival minute sentinels for WMATA prediction codes.
#define MIN_ARR (-1)
#define MIN_BRD (-2)
#define MIN_DLY (-3)

// One line and destination at a station: rows of the same station arrive together, nearest station
// first, each station's soonest train first.
typedef struct {
  char station[40];
  char detail[28];
  char route[4];
  char dir[32];
  int16_t mins[MAX_MINS];
  uint8_t num_mins;
  int walk;
} Row;

// A WMATA alert about one station; `routes` is space-separated ("RD OR").
typedef struct {
  char station[40];
  char routes[20];
  char title[24];
  char text[400];
  uint8_t kind; // ALERT_*
} Alert;

enum { ALERT_LIVE, ALERT_PLANNED, ALERT_LATER };

static Window *s_window;
static MenuLayer *s_menu;
static Alert s_alerts[MAX_ALERTS];
static int s_alert_count;
static Row s_rows[MAX_ROWS];
static int s_count;
static char s_status[48] = "Finding trains…";
// Until the phone's first update; meanwhile the rows saved at the last exit may be shown.
static bool s_loading = true;
static bool s_locating; // the times are for an old location while the phone finds a new one
static time_t s_updated;
static time_t s_located;

// The rows saved on exit, a line each as the phone sends them, in chunks from PERSIST_ROWS on.
#define PERSIST_SAVED_AT 1
#define PERSIST_ROWS_LENGTH 6
#define PERSIST_FILTER_STATIONS 4
#define PERSIST_UPDATED 5
#define PERSIST_TEXT_SIZE 8 // 0 the watch's, 1 small, 2 large
#define MAX_FILTER_STATIONS 8
#define PERSIST_ROWS 10
#define PERSIST_ROWS_MAX (10 * PERSIST_DATA_MAX_LENGTH)
#define CACHE_S (5 * 60)

static void prv_size_changed(void) {
  int size = persist_read_int(PERSIST_TEXT_SIZE);
  s_large = size ? size == 2 : preferred_content_size() >= PreferredContentSizeLarge;
}

static char s_station[40];
static char s_detail[40];
static const Row *s_shown[MAX_ROWS];
static int s_num_shown;

typedef struct {
  const char *label;
  size_t field;
  const char *options[MAX_OPTIONS];
  int num_options;
  char value[200]; // values picked, separated by '|'; none is all
  bool active;
} Filter;

static Filter s_filters[NUM_FILTERS] = {
  { .label = "Lines", .field = offsetof(Row, route) },
  { .label = "Destinations", .field = offsetof(Row, dir) },
};

static int16_t prv_parse_min(const char *s) {
  if (strncmp(s, "ARR", 3) == 0) {
    return MIN_ARR;
  }
  if (strncmp(s, "BRD", 3) == 0) {
    return MIN_BRD;
  }
  if (strncmp(s, "DLY", 3) == 0) {
    return MIN_DLY;
  }
  return (int16_t)atoi(s);
}

static void prv_format_min(int16_t v, char *buf, size_t sz) {
  if (v == MIN_ARR) {
    snprintf(buf, sz, "ARR");
  } else if (v == MIN_BRD) {
    snprintf(buf, sz, "BRD");
  } else if (v == MIN_DLY) {
    snprintf(buf, sz, "DLY");
  } else {
    snprintf(buf, sz, "%d", (int)v);
  }
}

static bool prv_is_picked(const Filter *filter, const char *value) {
  size_t len = strlen(value);
  for (const char *v = filter->value; *v;) {
    const char *end = strchr(v, '|');
    size_t n = end ? (size_t)(end - v) : strlen(v);
    if (n == len && strncmp(v, value, len) == 0) {
      return true;
    }
    if (!end) {
      break;
    }
    v = end + 1;
  }
  return false;
}

static void prv_toggle(Filter *filter, const char *value) {
  char next[sizeof(filter->value)] = "";
  bool removed = false;
  for (const char *v = filter->value; *v;) {
    const char *end = strchr(v, '|');
    size_t n = end ? (size_t)(end - v) : strlen(v);
    if (n == strlen(value) && strncmp(v, value, n) == 0) {
      removed = true;
    } else if (strlen(next) + n + 2 < sizeof(next)) {
      if (*next) {
        strcat(next, "|");
      }
      strncat(next, v, n);
    }
    if (!end) {
      break;
    }
    v = end + 1;
  }
  if (!removed && strlen(next) + strlen(value) + 2 < sizeof(next)) {
    if (*next) {
      strcat(next, "|");
    }
    strcat(next, value);
  }
  strcpy(filter->value, next);
}

static bool prv_has_route(const char *routes, const char *route) {
  size_t len = strlen(route);
  for (const char *r = routes; *r; r++) {
    if ((r == routes || r[-1] == ' ') && strncmp(r, route, len) == 0 && (r[len] == ' ' || !r[len])) {
      return true;
    }
  }
  return false;
}

/** The most pressing alert on this line at the shown station, or NULL. */
static const Alert *prv_line_alert(const char *route) {
  const Alert *found = NULL;
  for (int i = 0; i < s_alert_count; i++) {
    const Alert *alert = &s_alerts[i];
    if (strcmp(alert->station, s_station) == 0 && prv_has_route(alert->routes, route) &&
        (!found || alert->kind < found->kind)) {
      found = alert;
    }
  }
  return found;
}

static const char *prv_field(const Row *row, const Filter *filter) {
  return (const char *)row + filter->field;
}

static uint32_t prv_filter_key(int filter) {
  uint32_t hash = 5381;
  for (const char *c = s_station; *c; c++) {
    hash = hash * 33 + (uint8_t)*c;
  }
  return (hash & 0x7ffffff0) + filter;
}

static void prv_save_filters(void) {
  bool any = false;
  for (int f = 0; f < NUM_FILTERS; f++) {
    if (s_filters[f].value[0]) {
      persist_write_string(prv_filter_key(f), s_filters[f].value);
      any = true;
    } else {
      persist_delete(prv_filter_key(f));
    }
  }
  uint32_t base = prv_filter_key(0);
  uint32_t stations[MAX_FILTER_STATIONS + 1];
  int read = persist_read_data(PERSIST_FILTER_STATIONS, stations + 1, MAX_FILTER_STATIONS * sizeof(uint32_t));
  int n = 0;
  for (int i = 1; i <= (read > 0 ? read / (int)sizeof(uint32_t) : 0); i++) {
    if (stations[i] != base) {
      stations[n++] = stations[i];
    }
  }
  if (any) {
    memmove(stations + 1, stations, n * sizeof(uint32_t));
    stations[0] = base;
    n++;
  }
  if (n > MAX_FILTER_STATIONS) {
    for (int f = 0; f < NUM_FILTERS; f++) {
      persist_delete(stations[MAX_FILTER_STATIONS] + f);
    }
    n = MAX_FILTER_STATIONS;
  }
  if (n) {
    persist_write_data(PERSIST_FILTER_STATIONS, stations, n * sizeof(uint32_t));
  } else {
    persist_delete(PERSIST_FILTER_STATIONS);
  }
}

static void prv_select_station(const char *name) {
  strncpy(s_station, name, sizeof(s_station) - 1);
  s_station[sizeof(s_station) - 1] = '\0';
  for (int f = 0; f < NUM_FILTERS; f++) {
    s_filters[f].value[0] = '\0';
    persist_read_string(prv_filter_key(f), s_filters[f].value, sizeof(s_filters[f].value));
  }
}

static void prv_build(void) {
  bool found = false;
  for (int i = 0; i < s_count && !found; i++) {
    found = strcmp(s_rows[i].station, s_station) == 0;
  }
  if (!found && s_count) {
    prv_select_station(s_rows[0].station);
  }

  int index = 0, total = 0;
  for (int i = 0; i < s_count; i++) {
    if (i == 0 || strcmp(s_rows[i].station, s_rows[i - 1].station) != 0) {
      total++;
      if (strcmp(s_rows[i].station, s_station) == 0) {
        index = total;
      }
    }
  }

  for (int f = 0; f < NUM_FILTERS; f++) {
    Filter *filter = &s_filters[f];
    filter->num_options = 0;
    filter->active = false;
    for (int i = 0; i < s_count; i++) {
      const Row *row = &s_rows[i];
      if (strcmp(row->station, s_station) != 0) {
        continue;
      }
      snprintf(s_detail, sizeof(s_detail), total > 1 ? "%s · %d/%d" : "%s", row->detail, index, total);
      bool passes = true;
      for (int e = 0; e < f; e++) {
        const Filter *earlier = &s_filters[e];
        passes = passes && (!earlier->active || prv_is_picked(earlier, prv_field(row, earlier)));
      }
      if (!passes) {
        continue;
      }
      const char *value = prv_field(row, filter);
      bool seen = false;
      for (int o = 0; o < filter->num_options; o++) {
        seen = seen || strcmp(filter->options[o], value) == 0;
      }
      if (!seen && filter->num_options < MAX_OPTIONS) {
        filter->options[filter->num_options++] = value;
      }
      filter->active = filter->active || prv_is_picked(filter, value);
    }
  }

  s_num_shown = 0;
  for (int i = 0; i < s_count; i++) {
    const Row *row = &s_rows[i];
    bool shown = strcmp(row->station, s_station) == 0;
    for (int f = 0; f < NUM_FILTERS; f++) {
      const Filter *filter = &s_filters[f];
      shown = shown && (!filter->active || prv_is_picked(filter, prv_field(row, filter)));
    }
    if (shown) {
      s_shown[s_num_shown++] = row;
    }
  }
}

#if defined(PBL_COLOR)
static GColor prv_route_color(const char *route) {
  if (strcmp(route, "RD") == 0) return GColorFromHEX(0xda1b32);
  if (strcmp(route, "OR") == 0) return GColorFromHEX(0xf6921f);
  if (strcmp(route, "YL") == 0) return GColorFromHEX(0xffdf00);
  if (strcmp(route, "GR") == 0) return GColorFromHEX(0x04b157);
  if (strcmp(route, "BL") == 0) return GColorFromHEX(0x009ada);
  if (strcmp(route, "SV") == 0) return GColorFromHEX(0x7e969a);
  return GColorDarkGray;
}
#endif

/**
 * A "!" mark, shaped by kind so it reads in black and white too: a filled circle for a live delay,
 * a filled square for an advisory, an outlined square for anything starting later.
 */
static void prv_draw_alert_mark(GContext *ctx, GPoint center, uint8_t kind) {
  const int r = 8;
  GRect square = GRect(center.x - r, center.y - r, 2 * r + 1, 2 * r + 1);
  GColor text = GColorWhite;
  graphics_context_set_stroke_color(ctx, PBL_IF_COLOR_ELSE(GColorBlack, GColorWhite));
  if (kind == ALERT_LIVE) {
    graphics_context_set_fill_color(ctx, PBL_IF_COLOR_ELSE(GColorRed, GColorBlack));
    graphics_fill_circle(ctx, center, r);
#if !defined(PBL_COLOR)
    graphics_draw_circle(ctx, center, r);
#endif
  } else if (kind == ALERT_PLANNED) {
    graphics_context_set_fill_color(ctx, PBL_IF_COLOR_ELSE(GColorChromeYellow, GColorBlack));
    graphics_fill_rect(ctx, square, 2, GCornersAll);
    text = PBL_IF_COLOR_ELSE(GColorBlack, GColorWhite);
#if !defined(PBL_COLOR)
    graphics_draw_round_rect(ctx, square, 2);
#endif
  } else {
    graphics_context_set_fill_color(ctx, GColorWhite);
    graphics_fill_rect(ctx, square, 2, GCornersAll);
    graphics_context_set_stroke_color(ctx, GColorBlack);
    graphics_draw_round_rect(ctx, square, 2);
    text = GColorBlack;
  }
  graphics_context_set_text_color(ctx, text);
  graphics_draw_text(ctx, "!", fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD),
                     GRect(center.x - r, center.y - 10, 2 * r + 1, 20),
                     GTextOverflowModeFill, GTextAlignmentCenter, NULL);
}

static void prv_draw_badge(GContext *ctx, GPoint center, const char *glyph, GColor ink, GColor paper) {
  const int r = 8;
  GRect square = GRect(center.x - r, center.y - r, 2 * r + 1, 2 * r + 1);
  graphics_context_set_fill_color(ctx, paper);
  graphics_fill_rect(ctx, square, 2, GCornersAll);
  graphics_context_set_stroke_color(ctx, ink);
  graphics_draw_round_rect(ctx, square, 2);
  graphics_context_set_text_color(ctx, ink);
  graphics_draw_text(ctx, glyph, fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD),
                     GRect(center.x - r, center.y - 10, 2 * r + 1, 20),
                     GTextOverflowModeFill, GTextAlignmentCenter, NULL);
}

static int prv_text_width(const char *text, GFont font) {
  return graphics_text_layout_get_content_size(text, font, GRect(0, 0, 300, 40),
                                               GTextOverflowModeFill, GTextAlignmentLeft).w;
}

/** A DC Metro line's circle in its color with its 2-letter code inside; ink on black and white. */
static void prv_draw_bullet(GContext *ctx, GPoint center, int radius, const char *route, GColor ink) {
  GColor bullet = PBL_IF_COLOR_ELSE(prv_route_color(route), ink);
  graphics_context_set_fill_color(ctx, bullet);
  graphics_fill_circle(ctx, center, radius);
  bool dark_letter = gcolor_equal(bullet, GColorWhite) ||
                     gcolor_equal(bullet, GColorYellow) ||
                     gcolor_equal(bullet, GColorLightGray);
  graphics_context_set_text_color(ctx, dark_letter ? GColorBlack : GColorWhite);
  bool big = radius >= 20;
  const char *font_key = big ? FONT_KEY_GOTHIC_24_BOLD : FONT_KEY_GOTHIC_18_BOLD;
  int y_offset = big ? -16 : -13;
  graphics_draw_text(ctx, route, fonts_get_system_font(font_key),
                     GRect(center.x - radius, center.y + y_offset, radius * 2, 32),
                     GTextOverflowModeFill, GTextAlignmentCenter, NULL);
}

static void prv_draw_train(GContext *ctx, const Layer *cell, const Row *row, int position) {
  GRect bounds = grect_inset(layer_get_bounds(cell), GEdgeInsets(0, PBL_IF_ROUND_ELSE(24, 4)));
  bool highlighted = menu_cell_layer_is_highlighted(cell);
  GColor text_color = highlighted ? GColorWhite : GColorBlack;

  char number[8];
  snprintf(number, sizeof(number), "%d", position);
  graphics_context_set_text_color(ctx, text_color);
  graphics_draw_text(ctx, number, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
                     GRect(bounds.origin.x, bounds.origin.y + bounds.size.h / 2 - 12, POSITION_W, 22),
                     GTextOverflowModeFill, GTextAlignmentLeft, NULL);

  GPoint center = GPoint(bounds.origin.x + POSITION_W + BULLET_RADIUS, bounds.origin.y + bounds.size.h / 2);
  prv_draw_bullet(ctx, center, BULLET_RADIUS, row->route, text_color);
  const Alert *alert = prv_line_alert(row->route);
  if (alert) {
    prv_draw_alert_mark(ctx, GPoint(center.x + BULLET_RADIUS - 4, center.y - BULLET_RADIUS + 4), alert->kind);
  }

  int left = center.x + BULLET_RADIUS + TEXT_GAP;
  int right = bounds.origin.x + bounds.size.w;
  int x = left;
  int y = bounds.origin.y + 2;
  for (int i = 0; i < row->num_mins; i++) {
    int16_t v = row->mins[i];
    bool missed = (v != MIN_DLY) && ((v < 0 ? 0 : v) < row->walk);
    GFont font = fonts_get_system_font(TIMES_FONT);
    graphics_context_set_text_color(ctx, text_color);
    char token[8];
    prv_format_min(v, token, sizeof(token));
    char text[16];
    snprintf(text, sizeof(text), missed ? "(%s)" : "%s", token);
    if (i + 1 < row->num_mins) {
      strcat(text, ", ");
    }
    graphics_draw_text(ctx, text, font, GRect(x, y + TIMES_Y, right - x, 34), GTextOverflowModeFill,
                       GTextAlignmentLeft, NULL);
    x += prv_text_width(text, font);
  }
  if (row->num_mins > 0 && row->mins[row->num_mins - 1] >= 0) {
    GFont small = fonts_get_system_font(FONT_KEY_GOTHIC_18);
    graphics_context_set_text_color(ctx, text_color);
    if (x + prv_text_width(" min", small) <= right) {
      graphics_draw_text(ctx, " min", small, GRect(x, y + MIN_Y, right - x, 22), GTextOverflowModeFill,
                         GTextAlignmentLeft, NULL);
    }
  }
  graphics_draw_text(ctx, row->dir, fonts_get_system_font(DIR_FONT), GRect(left, y + DIR_Y, right - left, 28),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
}

static const char *prv_next_field(const char *p, char *dest, size_t size) {
  size_t n = 0;
  while (*p && *p != '\t' && *p != '\n') {
    if (n + 1 < size) {
      dest[n++] = *p;
    }
    p++;
  }
  dest[n] = '\0';
  return *p == '\t' ? p + 1 : p;
}

// ---------------------------------------------------------------- scrollable text viewer

static Window *s_text_window;
static ScrollLayer *s_text_scroll;
static TextLayer *s_text_title_layer;
static TextLayer *s_text_body_layer;
static char s_text_title[56];
static char s_text_body[400];
static bool s_timeout_shown;

static void prv_text_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect bounds = layer_get_bounds(root);
  GTextAlignment align = PBL_IF_ROUND_ELSE(GTextAlignmentCenter, GTextAlignmentLeft);
  int inset = PBL_IF_ROUND_ELSE(24, 6);
  int width = bounds.size.w - 2 * inset;
  int top = PBL_IF_ROUND_ELSE(16, 2);
  s_text_scroll = scroll_layer_create(bounds);
  scroll_layer_set_click_config_onto_window(s_text_scroll, window);
  s_text_title_layer = text_layer_create(GRect(inset, top, width, 2000));
  text_layer_set_font(s_text_title_layer, fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD));
  text_layer_set_text(s_text_title_layer, s_text_title);
  text_layer_set_text_alignment(s_text_title_layer, align);
  GSize title = text_layer_get_content_size(s_text_title_layer);
  int y = top + title.h + 4;
  s_text_body_layer = text_layer_create(GRect(inset, y, width, 2000));
  text_layer_set_font(s_text_body_layer, fonts_get_system_font(DIR_FONT));
  text_layer_set_text(s_text_body_layer, s_text_body);
  text_layer_set_text_alignment(s_text_body_layer, align);
  GSize body = text_layer_get_content_size(s_text_body_layer);
  layer_set_frame(text_layer_get_layer(s_text_title_layer), GRect(inset, top, width, title.h + 4));
  layer_set_frame(text_layer_get_layer(s_text_body_layer), GRect(inset, y, width, body.h + 4));
  scroll_layer_add_child(s_text_scroll, text_layer_get_layer(s_text_title_layer));
  scroll_layer_add_child(s_text_scroll, text_layer_get_layer(s_text_body_layer));
  scroll_layer_set_content_size(s_text_scroll, GSize(bounds.size.w, y + body.h + PBL_IF_ROUND_ELSE(40, 12)));
  layer_add_child(root, scroll_layer_get_layer(s_text_scroll));
}

static void prv_text_window_unload(Window *window) {
  text_layer_destroy(s_text_title_layer);
  text_layer_destroy(s_text_body_layer);
  scroll_layer_destroy(s_text_scroll);
  window_destroy(s_text_window);
  s_text_window = NULL;
  s_timeout_shown = false;
}

static void prv_show_text(const char *title, const char *body) {
  strncpy(s_text_title, title, sizeof(s_text_title) - 1);
  s_text_title[sizeof(s_text_title) - 1] = '\0';
  strncpy(s_text_body, body, sizeof(s_text_body) - 1);
  s_text_body[sizeof(s_text_body) - 1] = '\0';
  s_text_window = window_create();
  window_set_window_handlers(s_text_window, (WindowHandlers) {
    .load = prv_text_window_load,
    .unload = prv_text_window_unload,
  });
  window_stack_push(s_text_window, true);
}

static void prv_show_alert(const Alert *alert, const char *route) {
  char title[sizeof(s_text_title)];
  snprintf(title, sizeof(title), "%s %s", route, alert->title);
  prv_show_text(title, alert->text);
}

static void prv_step_menu(MenuLayer *menu, MenuIndex last, ClickRecognizerRef recognizer, bool up) {
  MenuIndex at = menu_layer_get_selected_index(menu);
  MenuIndex edge = up ? MenuIndex(0, 0) : last;
  if (!click_recognizer_is_repeating(recognizer) && at.section == edge.section && at.row == edge.row) {
    menu_layer_set_selected_index(menu, up ? last : MenuIndex(0, 0), up ? MenuRowAlignBottom : MenuRowAlignTop,
                                  true);
  } else {
    menu_layer_set_selected_next(menu, up, MenuRowAlignCenter, true);
  }
}

// ---------------------------------------------------------------- train & station detail

#define MAX_DETAIL_ITEMS 20
#define DETAIL_FONT (s_large ? FONT_KEY_GOTHIC_24 : FONT_KEY_GOTHIC_18)
#define DETAIL_ROW_HEIGHT (s_large ? 34 : 28)
#define ALERT_ROW_HEIGHT (s_large ? 36 : 30)
#define ICON_W 16

static void prv_draw_location_icon(GContext *ctx, GPoint origin, GColor ink, GColor paper);

typedef struct {
  char kind; // 'T' train, 'E' elevator/escalator outage, 'H' hours, 'M' station entrance (maps URL)
  char left[48];
  char right[200];
} DetailItem;

static Window *s_detail_window;
static MenuLayer *s_detail_menu;
static Row s_detail_row;
static char s_detail_key[100]; // "station\troute\tdirection"
static const Alert *s_detail_alerts[MAX_ALERTS];
static int s_num_detail_alerts;
static DetailItem s_detail_items[MAX_DETAIL_ITEMS];
static int s_num_detail_items;
static char s_detail_subtitle[40];
static const char *s_detail_status;

static void prv_detail_find_alerts(void) {
  s_num_detail_alerts = 0;
  for (int i = 0; i < s_alert_count; i++) {
    const Alert *alert = &s_alerts[i];
    if (strcmp(alert->station, s_detail_row.station) == 0 && prv_has_route(alert->routes, s_detail_row.route)) {
      s_detail_alerts[s_num_detail_alerts++] = alert;
    }
  }
}

static uint16_t prv_detail_num_rows(MenuLayer *menu, uint16_t section, void *context) {
  return 1 + s_num_detail_alerts + (s_detail_status ? 1 : s_num_detail_items);
}

static int16_t prv_detail_row_height(MenuLayer *menu, MenuIndex *index, void *context) {
  if (index->row == 0) {
    return TRAIN_ROW_HEIGHT;
  }
  if (index->row <= s_num_detail_alerts) {
    return ALERT_ROW_HEIGHT;
  }
  return DETAIL_ROW_HEIGHT;
}

static void prv_detail_draw_row(GContext *ctx, const Layer *cell, MenuIndex *index, void *context) {
  GRect bounds = grect_inset(layer_get_bounds(cell), GEdgeInsets(0, PBL_IF_ROUND_ELSE(24, 4)));
  bool highlighted = menu_cell_layer_is_highlighted(cell);
  GColor ink = highlighted ? GColorWhite : GColorBlack;
  GColor paper = highlighted ? GColorBlack : GColorWhite;
  graphics_context_set_text_color(ctx, ink);
  if (index->row == 0) {
    GPoint center = GPoint(bounds.origin.x + BULLET_RADIUS, bounds.origin.y + bounds.size.h / 2);
    prv_draw_bullet(ctx, center, BULLET_RADIUS, s_detail_row.route, ink);
    int left = center.x + BULLET_RADIUS + TEXT_GAP;
    GRect text = GRect(left, bounds.origin.y, bounds.origin.x + bounds.size.w - left, bounds.size.h);
    graphics_context_set_text_color(ctx, ink);
    graphics_draw_text(ctx, s_detail_row.dir, fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD),
                       GRect(text.origin.x, text.origin.y - 2, text.size.w, 28), GTextOverflowModeTrailingEllipsis,
                       GTextAlignmentLeft, NULL);
    graphics_draw_text(ctx, s_detail_subtitle, fonts_get_system_font(FONT_KEY_GOTHIC_18),
                       GRect(text.origin.x, text.origin.y + 24, text.size.w, 22), GTextOverflowModeTrailingEllipsis,
                       GTextAlignmentLeft, NULL);
    return;
  }
  int i = index->row - 1;
  if (i < s_num_detail_alerts) {
    const Alert *alert = s_detail_alerts[i];
    const int r = 8;
    prv_draw_alert_mark(ctx, GPoint(bounds.origin.x + r, bounds.origin.y + bounds.size.h / 2), alert->kind);
    graphics_context_set_text_color(ctx, ink);
    int left = bounds.origin.x + 2 * r + 6;
    graphics_draw_text(ctx, alert->title, fonts_get_system_font(PBL_IF_ROUND_ELSE(FONT_KEY_GOTHIC_18_BOLD, DIR_FONT)),
                       GRect(left, bounds.origin.y + (bounds.size.h - 28) / 2, bounds.origin.x + bounds.size.w - left, 28),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
    return;
  }
  i -= s_num_detail_alerts;
  GFont font = fonts_get_system_font(DETAIL_FONT);
  int y = bounds.origin.y + (bounds.size.h - DETAIL_ROW_HEIGHT) / 2;
  if (s_detail_status) {
    graphics_draw_text(ctx, s_detail_status, font,
                       GRect(bounds.origin.x, y, bounds.size.w, DETAIL_ROW_HEIGHT),
                       GTextOverflowModeTrailingEllipsis,
                       PBL_IF_ROUND_ELSE(GTextAlignmentCenter, GTextAlignmentLeft), NULL);
    return;
  }

  const DetailItem *item = &s_detail_items[i];
  if (item->kind == 'T') {
    const int eta_w = PBL_IF_ROUND_ELSE(56, 54);
    graphics_draw_text(ctx, item->left, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
                       GRect(bounds.origin.x, y + (s_large ? 3 : 2), eta_w - 6, DETAIL_ROW_HEIGHT),
                       GTextOverflowModeFill, GTextAlignmentRight, NULL);
    graphics_draw_text(ctx, item->right, font,
                       GRect(bounds.origin.x + eta_w, y, bounds.size.w - eta_w, DETAIL_ROW_HEIGHT),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
  } else if (item->kind == 'E') {
    const int r = 8;
    prv_draw_badge(ctx, GPoint(bounds.origin.x + r, bounds.origin.y + bounds.size.h / 2), "E", ink, paper);
    graphics_context_set_text_color(ctx, ink);
    int left = bounds.origin.x + 2 * r + 6;
    graphics_draw_text(ctx, item->left, fonts_get_system_font(FONT_KEY_GOTHIC_18),
                       GRect(left, y + (s_large ? 3 : 2), bounds.origin.x + bounds.size.w - left, DETAIL_ROW_HEIGHT),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
  } else if (item->kind == 'M') {
    prv_draw_location_icon(ctx, GPoint(bounds.origin.x, bounds.origin.y + (bounds.size.h - ICON_W) / 2), ink, paper);
    graphics_context_set_text_color(ctx, ink);
    int left = bounds.origin.x + ICON_W + 6;
    graphics_draw_text(ctx, item->left, fonts_get_system_font(FONT_KEY_GOTHIC_18),
                       GRect(left, y + (s_large ? 3 : 2), bounds.origin.x + bounds.size.w - left, DETAIL_ROW_HEIGHT),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
  } else {
    graphics_draw_text(ctx, item->right, fonts_get_system_font(FONT_KEY_GOTHIC_18),
                       GRect(bounds.origin.x, y + (s_large ? 3 : 2), bounds.size.w, DETAIL_ROW_HEIGHT),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
  }
}

static void prv_detail_select(ClickRecognizerRef recognizer, void *context) {
  MenuIndex index = menu_layer_get_selected_index(s_detail_menu);
  if (index.row < 1) {
    return;
  }
  int i = index.row - 1;
  if (i < s_num_detail_alerts) {
    prv_show_alert(s_detail_alerts[i], s_detail_row.route);
    return;
  }
  if (s_detail_status) {
    return;
  }
  i -= s_num_detail_alerts;
  if (i < s_num_detail_items) {
    const DetailItem *item = &s_detail_items[i];
    if (item->kind == 'E') {
      prv_show_text(item->left, item->right);
    } else if (item->kind == 'H') {
      char title[sizeof(s_text_title)];
      snprintf(title, sizeof(title), "%s", s_detail_row.station);
      prv_show_text(title, item->right);
    } else if (item->kind == 'M' && item->right[0]) {
      DictionaryIterator *iter;
      if (app_message_outbox_begin(&iter) == APP_MSG_OK) {
        dict_write_cstring(iter, MESSAGE_KEY_OPEN_URL, item->right);
        app_message_outbox_send();
        vibes_short_pulse();
      }
    }
  }
}

static void prv_detail_step(ClickRecognizerRef recognizer, bool up) {
  prv_step_menu(s_detail_menu, MenuIndex(0, prv_detail_num_rows(s_detail_menu, 0, NULL) - 1), recognizer, up);
}

static void prv_detail_up_click(ClickRecognizerRef recognizer, void *context) {
  prv_detail_step(recognizer, true);
}

static void prv_detail_down_click(ClickRecognizerRef recognizer, void *context) {
  prv_detail_step(recognizer, false);
}

static void prv_detail_click_config(void *context) {
  window_single_repeating_click_subscribe(BUTTON_ID_UP, 100, prv_detail_up_click);
  window_single_repeating_click_subscribe(BUTTON_ID_DOWN, 100, prv_detail_down_click);
  window_single_click_subscribe(BUTTON_ID_SELECT, prv_detail_select);
}

static void prv_detail_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  s_detail_menu = menu_layer_create(layer_get_bounds(root));
  menu_layer_set_callbacks(s_detail_menu, NULL, (MenuLayerCallbacks) {
    .get_num_rows = prv_detail_num_rows,
    .get_cell_height = prv_detail_row_height,
    .draw_row = prv_detail_draw_row,
  });
  menu_layer_set_highlight_colors(s_detail_menu, GColorBlack, GColorWhite);
  window_set_click_config_provider(window, prv_detail_click_config);
  layer_add_child(root, menu_layer_get_layer(s_detail_menu));
}

static void prv_detail_window_unload(Window *window) {
  menu_layer_destroy(s_detail_menu);
  s_detail_menu = NULL;
  window_destroy(s_detail_window);
  s_detail_window = NULL;
}

static void prv_read_detail(const char *p) {
  p = prv_next_field(p, s_detail_subtitle, sizeof(s_detail_subtitle));
  s_num_detail_items = 0;
  while (*p == '\n' && p[1] && s_num_detail_items < MAX_DETAIL_ITEMS) {
    char kind_buf[8];
    p = prv_next_field(p + 1, kind_buf, sizeof(kind_buf));
    DetailItem *item = &s_detail_items[s_num_detail_items];
    item->kind = kind_buf[0] ? kind_buf[0] : 'H';
    p = prv_next_field(p, item->left, sizeof(item->left));
    p = prv_next_field(p, item->right, sizeof(item->right));
    s_num_detail_items++;
  }
  s_detail_status = s_num_detail_items ? NULL : "No details available";
}

static void prv_show_detail(const Row *row) {
  s_detail_row = *row;
  snprintf(s_detail_key, sizeof(s_detail_key), "%s\t%s\t%s", row->station, row->route, row->dir);
  s_detail_subtitle[0] = '\0';
  s_num_detail_items = 0;
  s_detail_status = "Loading details…";
  DictionaryIterator *iter;
  if (app_message_outbox_begin(&iter) == APP_MSG_OK) {
    dict_write_cstring(iter, MESSAGE_KEY_DETAIL, s_detail_key);
    app_message_outbox_send();
  } else {
    s_detail_status = "Can't reach the phone";
  }
  prv_detail_find_alerts();
  s_detail_window = window_create();
  window_set_window_handlers(s_detail_window, (WindowHandlers) {
    .load = prv_detail_window_load,
    .unload = prv_detail_window_unload,
  });
  window_stack_push(s_detail_window, true);
}

// ---------------------------------------------------------------- filters

static Window *s_filters_window;
static MenuLayer *s_filters_menu;

static void prv_select_first_train(void) {
#if defined(PBL_ROUND)
  static bool done;
  if (!done && s_menu && s_count && s_num_shown) {
    menu_layer_set_selected_index(s_menu, MenuIndex(0, FIXED_ROWS), MenuRowAlignCenter, false);
    done = true;
  }
#endif
}

static void prv_reload(void) {
  prv_build();
  menu_layer_reload_data(s_menu);
  prv_select_first_train();
  if (s_filters_menu) {
    menu_layer_reload_data(s_filters_menu);
  }
  if (s_detail_menu) {
    prv_detail_find_alerts();
    menu_layer_reload_data(s_detail_menu);
  }
}

static uint16_t prv_filters_num_sections(MenuLayer *menu, void *context) {
  return 1 + NUM_FILTERS;
}

static uint16_t prv_filters_num_rows(MenuLayer *menu, uint16_t section, void *context) {
  return section ? s_filters[section - 1].num_options : 1;
}

static int16_t prv_filters_header_height(MenuLayer *menu, uint16_t section, void *context) {
  return section ? 24 : 0;
}

static void prv_filters_draw_header(GContext *ctx, const Layer *cell, uint16_t section, void *context) {
  if (!section) {
    return;
  }
  graphics_context_set_text_color(ctx, GColorBlack);
  graphics_draw_text(ctx, s_filters[section - 1].label, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
                     grect_inset(layer_get_bounds(cell), GEdgeInsets(0, PBL_IF_ROUND_ELSE(24, 4))),
                     GTextOverflowModeTrailingEllipsis, PBL_IF_ROUND_ELSE(GTextAlignmentCenter, GTextAlignmentLeft),
                     NULL);
}

static void prv_filters_draw_row(GContext *ctx, const Layer *cell, MenuIndex *index, void *context) {
  GRect bounds = grect_inset(layer_get_bounds(cell), GEdgeInsets(0, PBL_IF_ROUND_ELSE(24, 6)));
  GColor ink = menu_cell_layer_is_highlighted(cell) ? GColorWhite : GColorBlack;
  if (!index->section) {
    graphics_context_set_text_color(ctx, ink);
    graphics_draw_text(ctx, "Clear all", fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD),
                       GRect(bounds.origin.x, bounds.origin.y + (bounds.size.h - 30) / 2, bounds.size.w, 30),
                       GTextOverflowModeTrailingEllipsis, PBL_IF_ROUND_ELSE(GTextAlignmentCenter, GTextAlignmentLeft),
                       NULL);
    return;
  }
  const Filter *filter = &s_filters[index->section - 1];
  const char *option = filter->options[index->row];
  const int box = 16;
  GRect check = GRect(bounds.origin.x + bounds.size.w - box, bounds.origin.y + (bounds.size.h - box) / 2, box, box);
  graphics_context_set_stroke_color(ctx, ink);
  graphics_context_set_fill_color(ctx, ink);
  graphics_draw_round_rect(ctx, check, 2);
  if (prv_is_picked(filter, option)) {
    graphics_fill_rect(ctx, grect_inset(check, GEdgeInsets(3)), 1, GCornersAll);
  }
  if (filter == &s_filters[0]) {
    const int radius = 14;
    prv_draw_bullet(ctx, GPoint(bounds.origin.x + radius, bounds.origin.y + bounds.size.h / 2), radius, option, ink);
    return;
  }
  graphics_context_set_text_color(ctx, ink);
  graphics_draw_text(ctx, option, fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD),
                     GRect(bounds.origin.x, bounds.origin.y + (bounds.size.h - 30) / 2, bounds.size.w - box - 6, 30),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
}

static void prv_filters_select(MenuLayer *menu, MenuIndex *index, void *context) {
  if (!index->section) {
    for (int f = 0; f < NUM_FILTERS; f++) {
      s_filters[f].value[0] = '\0';
    }
  } else {
    Filter *filter = &s_filters[index->section - 1];
    prv_toggle(filter, filter->options[index->row]);
  }
  prv_save_filters();
  prv_reload();
}

static void prv_filters_step(ClickRecognizerRef recognizer, bool up) {
  MenuIndex last = MenuIndex(0, 0);
  for (int f = 0; f < NUM_FILTERS; f++) {
    if (s_filters[f].num_options) {
      last = MenuIndex(f + 1, s_filters[f].num_options - 1);
    }
  }
  prv_step_menu(s_filters_menu, last, recognizer, up);
}

static void prv_filters_up_click(ClickRecognizerRef recognizer, void *context) {
  prv_filters_step(recognizer, true);
}

static void prv_filters_down_click(ClickRecognizerRef recognizer, void *context) {
  prv_filters_step(recognizer, false);
}

static void prv_filters_select_click(ClickRecognizerRef recognizer, void *context) {
  MenuIndex index = menu_layer_get_selected_index(s_filters_menu);
  prv_filters_select(s_filters_menu, &index, NULL);
}

static void prv_filters_click_config(void *context) {
  window_single_repeating_click_subscribe(BUTTON_ID_UP, 100, prv_filters_up_click);
  window_single_repeating_click_subscribe(BUTTON_ID_DOWN, 100, prv_filters_down_click);
  window_single_click_subscribe(BUTTON_ID_SELECT, prv_filters_select_click);
}

static void prv_filters_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  s_filters_menu = menu_layer_create(layer_get_bounds(root));
  menu_layer_set_callbacks(s_filters_menu, NULL, (MenuLayerCallbacks) {
    .get_num_sections = prv_filters_num_sections,
    .get_num_rows = prv_filters_num_rows,
    .get_header_height = prv_filters_header_height,
    .draw_header = prv_filters_draw_header,
    .draw_row = prv_filters_draw_row,
    .select_click = prv_filters_select,
  });
  menu_layer_set_highlight_colors(s_filters_menu, GColorBlack, GColorWhite);
  window_set_click_config_provider(window, prv_filters_click_config);
  layer_add_child(root, menu_layer_get_layer(s_filters_menu));
}

static void prv_filters_window_unload(Window *window) {
  menu_layer_destroy(s_filters_menu);
  s_filters_menu = NULL;
  window_destroy(s_filters_window);
  s_filters_window = NULL;
}

static void prv_show_filters(void) {
  s_filters_window = window_create();
  window_set_window_handlers(s_filters_window, (WindowHandlers) {
    .load = prv_filters_window_load,
    .unload = prv_filters_window_unload,
  });
  window_stack_push(s_filters_window, true);
}

// ---------------------------------------------------------------- departures

static AppTimer *s_updated_timer;
static AppTimer *s_loading_timer;
static const int UPDATED_STEPS_S[] = { 15, 30, 60 };

#define STALE_TIMES_S 120
#define LOADING_TIMEOUT_MS (15 * 1000)

static void prv_cancel_loading_timer(void) {
  if (s_loading_timer) {
    app_timer_cancel(s_loading_timer);
    s_loading_timer = NULL;
  }
}

static void prv_loading_timeout(void *context) {
  s_loading_timer = NULL;
  if (!s_loading || s_count) {
    return;
  }
  snprintf(s_status, sizeof(s_status), "Location unavailable");
  if (s_menu) {
    menu_layer_reload_data(s_menu);
  }
  if (!s_text_window) {
    s_timeout_shown = true;
    prv_show_text("Location unavailable",
                  "Your location could not be determined. Check location settings on your phone and try again.");
  }
}

static bool prv_location_stale(void) {
  return s_locating || (s_located && s_updated - s_located >= 60);
}

static bool prv_times_stale(void) {
  return s_loading || time(NULL) - s_updated >= STALE_TIMES_S;
}

static void prv_draw_location_icon(GContext *ctx, GPoint origin, GColor ink, GColor paper) {
  GPoint c = GPoint(origin.x + ICON_W / 2, origin.y + 6);
  graphics_context_set_fill_color(ctx, ink);
  graphics_context_set_stroke_color(ctx, ink);
  graphics_fill_circle(ctx, c, 5);
  for (int i = 0; i < 6; i++) {
    graphics_draw_line(ctx, GPoint(c.x - 4 + i * 4 / 6, c.y + 3 + i), GPoint(c.x + 4 - i * 4 / 6, c.y + 3 + i));
  }
  graphics_context_set_fill_color(ctx, paper);
  graphics_fill_circle(ctx, c, 2);
}

static void prv_draw_times_icon(GContext *ctx, GPoint origin, GColor ink) {
  GPoint c = GPoint(origin.x + ICON_W / 2, origin.y + ICON_W / 2);
  graphics_context_set_stroke_color(ctx, ink);
  graphics_context_set_stroke_width(ctx, 2);
  graphics_draw_circle(ctx, c, 6);
  graphics_draw_line(ctx, c, GPoint(c.x, c.y - 4));
  graphics_draw_line(ctx, c, GPoint(c.x + 3, c.y));
  graphics_context_set_stroke_width(ctx, 1);
}

static void prv_updated_text(char *text, size_t size, int age) {
  for (size_t i = 0; i < ARRAY_LENGTH(UPDATED_STEPS_S); i++) {
    if (age < UPDATED_STEPS_S[i]) {
      snprintf(text, size, UPDATED_STEPS_S[i] < 60 ? "Updated less than %d s ago" : "Updated less than a minute ago",
               UPDATED_STEPS_S[i]);
      return;
    }
  }
  snprintf(text, size, "Updated %d min ago", age / 60);
}

static void prv_schedule_updated(void *context) {
  s_updated_timer = NULL;
  if (!s_updated) {
    return;
  }
  layer_mark_dirty(menu_layer_get_layer(s_menu));
  int age = time(NULL) - s_updated;
  int next = (age / 60 + 1) * 60;
  for (int i = ARRAY_LENGTH(UPDATED_STEPS_S) - 1; i >= 0; i--) {
    if (age < UPDATED_STEPS_S[i]) {
      next = UPDATED_STEPS_S[i];
    }
  }
  s_updated_timer = app_timer_register((next - age) * 1000, prv_schedule_updated, NULL);
}

static void prv_updated_changed(void) {
  if (s_updated_timer) {
    app_timer_cancel(s_updated_timer);
  }
  prv_schedule_updated(NULL);
}

static uint16_t prv_num_rows(MenuLayer *menu, uint16_t section, void *context) {
  if (!s_count) {
    return 1;
  }
  return FIXED_ROWS + (s_num_shown ? s_num_shown : 1) + (s_updated ? 1 : 0);
}

static int16_t prv_row_height(MenuLayer *menu, MenuIndex *index, void *context) {
  if (!s_count) {
    return 44;
  }
  if (index->row == 0) {
    return 58;
  }
  if (index->row < FIXED_ROWS) {
    return 30;
  }
  if (index->row >= FIXED_ROWS + (s_num_shown ? s_num_shown : 1)) {
    return PBL_IF_ROUND_ELSE(44, 24);
  }
  return TRAIN_ROW_HEIGHT;
}

static void prv_draw_row(GContext *ctx, const Layer *cell, MenuIndex *index, void *context) {
  if (!s_count) {
    menu_cell_basic_draw(ctx, cell, s_status, NULL, NULL);
    return;
  }
  GRect text = grect_inset(layer_get_bounds(cell), GEdgeInsets(0, PBL_IF_ROUND_ELSE(24, 4)));
  GTextAlignment align = PBL_IF_ROUND_ELSE(GTextAlignmentCenter, GTextAlignmentLeft);
  graphics_context_set_text_color(ctx, menu_cell_layer_is_highlighted(cell) ? GColorWhite : GColorBlack);
  if (index->row == 0) {
    align = GTextAlignmentCenter;
    bool highlighted = menu_cell_layer_is_highlighted(cell);
    GColor ink = highlighted ? GColorWhite : PBL_IF_COLOR_ELSE(GColorOrange, GColorBlack);
    GColor paper = highlighted ? GColorBlack : GColorWhite;
    int loading_w = 0;
    if (prv_times_stale()) {
      loading_w += ICON_W + 2;
      prv_draw_times_icon(ctx, GPoint(text.origin.x + text.size.w - loading_w, text.origin.y + 4), ink);
    }
    if (prv_location_stale()) {
      loading_w += ICON_W + 2;
      prv_draw_location_icon(ctx, GPoint(text.origin.x + text.size.w - loading_w, text.origin.y + 4), ink, paper);
    }
    graphics_draw_text(ctx, s_station, fonts_get_system_font(FONT_KEY_GOTHIC_28_BOLD),
                       GRect(text.origin.x + loading_w, text.origin.y - 4, text.size.w - 2 * loading_w, 32),
                       GTextOverflowModeTrailingEllipsis, align, NULL);
    int y = text.origin.y + 30;
    graphics_draw_text(ctx, s_detail, fonts_get_system_font(FONT_KEY_GOTHIC_18), GRect(text.origin.x, y, text.size.w, 22),
                       GTextOverflowModeTrailingEllipsis, align, NULL);
    return;
  }
  if (index->row < FIXED_ROWS) {
    GPoint at = GPoint(text.origin.x, text.origin.y + 9);
    GPathInfo funnel_info = {
      .num_points = 6,
      .points = (GPoint[]) { {0, 0}, {14, 0}, {9, 6}, {9, 13}, {5, 11}, {5, 6} },
    };
    GPath *funnel = gpath_create(&funnel_info);
    gpath_move_to(funnel, at);
    graphics_context_set_fill_color(ctx, menu_cell_layer_is_highlighted(cell) ? GColorWhite : GColorBlack);
    gpath_draw_filled(ctx, funnel);
    gpath_destroy(funnel);
    text.origin.x += 20;
    text.size.w -= 20;
    static char label[96];
    label[0] = '\0';
    bool any = false;
    for (int f = 0; f < NUM_FILTERS; f++) {
      const Filter *filter = &s_filters[f];
      if (!filter->active) {
        continue;
      }
      if (any) {
        strncat(label, " · ", sizeof(label) - strlen(label) - 1);
      }
      bool first = true;
      for (int o = 0; o < filter->num_options; o++) {
        if (prv_is_picked(filter, filter->options[o])) {
          if (!first) {
            strncat(label, f ? ", " : " ", sizeof(label) - strlen(label) - 1);
          }
          strncat(label, filter->options[o], sizeof(label) - strlen(label) - 1);
          first = false;
        }
      }
      any = true;
    }
    if (!any) {
      strncat(label, "All trains", sizeof(label) - strlen(label) - 1);
    }
    graphics_draw_text(ctx, label, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
                       GRect(text.origin.x, text.origin.y + 3, text.size.w, 22),
                       GTextOverflowModeTrailingEllipsis, align, NULL);
    return;
  }
  if (index->row >= FIXED_ROWS + (s_num_shown ? s_num_shown : 1)) {
    char updated[40];
    prv_updated_text(updated, sizeof(updated), time(NULL) - s_updated);
    graphics_draw_text(ctx, updated, fonts_get_system_font(FONT_KEY_GOTHIC_18), GRect(text.origin.x, text.origin.y, text.size.w, 22),
                       GTextOverflowModeTrailingEllipsis, align, NULL);
    return;
  }
  if (!s_num_shown) {
    menu_cell_basic_draw(ctx, cell, "No trains", "for these filters", NULL);
    return;
  }
  prv_draw_train(ctx, cell, s_shown[index->row - FIXED_ROWS], index->row - FIXED_ROWS + 1);
}

static void prv_select(MenuLayer *menu, MenuIndex *index, void *context) {
  if (!s_count) {
    return;
  }
  if (index->row >= FIXED_ROWS) {
    int row = index->row - FIXED_ROWS;
    if (row < s_num_shown) {
      prv_show_detail(s_shown[row]);
    }
    return;
  }
  if (index->row == 0) {
    const char *next = s_rows[0].station;
    for (int i = 1; i < s_count; i++) {
      if (strcmp(s_rows[i - 1].station, s_station) == 0 && strcmp(s_rows[i].station, s_station) != 0) {
        next = s_rows[i].station;
        break;
      }
    }
    prv_select_station(next);
  } else {
    prv_show_filters();
    return;
  }
  prv_reload();
}

static void prv_step(ClickRecognizerRef recognizer, bool up) {
  prv_step_menu(s_menu, MenuIndex(0, prv_num_rows(s_menu, 0, NULL) - 1), recognizer, up);
}

static void prv_up_click(ClickRecognizerRef recognizer, void *context) {
  prv_step(recognizer, true);
}

static void prv_down_click(ClickRecognizerRef recognizer, void *context) {
  prv_step(recognizer, false);
}

static void prv_select_click(ClickRecognizerRef recognizer, void *context) {
  MenuIndex index = menu_layer_get_selected_index(s_menu);
  prv_select(s_menu, &index, NULL);
}

static void prv_click_config(void *context) {
  window_single_repeating_click_subscribe(BUTTON_ID_UP, 100, prv_up_click);
  window_single_repeating_click_subscribe(BUTTON_ID_DOWN, 100, prv_down_click);
  window_single_click_subscribe(BUTTON_ID_SELECT, prv_select_click);
}

static void prv_copy(DictionaryIterator *iter, uint32_t key, char *dest, size_t size) {
  Tuple *t = dict_find(iter, key);
  if (t) {
    strncpy(dest, t->value->cstring, size - 1);
    dest[size - 1] = '\0';
  }
}

static int prv_read_rows(const char *p, int index) {
  int i = index;
  while (*p && i < MAX_ROWS) {
    Row *row = &s_rows[i++];
    char number[8];
    char mins[24];
    p = prv_next_field(p, row->station, sizeof(row->station));
    p = prv_next_field(p, row->detail, sizeof(row->detail));
    p = prv_next_field(p, number, sizeof(number));
    row->walk = atoi(number);
    p = prv_next_field(p, row->route, sizeof(row->route));
    p = prv_next_field(p, row->dir, sizeof(row->dir));
    p = prv_next_field(p, mins, sizeof(mins));
    row->num_mins = 0;
    for (const char *m = mins; *m && row->num_mins < MAX_MINS; m++) {
      if (m == mins || m[-1] == ',') {
        row->mins[row->num_mins++] = prv_parse_min(m);
      }
    }
    if (*p == '\n') {
      p++;
    }
  }
  return i;
}

static void prv_alert_inbox(DictionaryIterator *iter, Tuple *total) {
  int count = total->value->int32 < MAX_ALERTS ? total->value->int32 : MAX_ALERTS;
  Tuple *index = dict_find(iter, MESSAGE_KEY_A_INDEX);
  if (index) {
    int i = index->value->int32;
    if (i >= MAX_ALERTS) {
      return;
    }
    Alert *alert = &s_alerts[i];
    prv_copy(iter, MESSAGE_KEY_A_STATION, alert->station, sizeof(alert->station));
    prv_copy(iter, MESSAGE_KEY_A_ROUTES, alert->routes, sizeof(alert->routes));
    prv_copy(iter, MESSAGE_KEY_A_TITLE, alert->title, sizeof(alert->title));
    prv_copy(iter, MESSAGE_KEY_A_TEXT, alert->text, sizeof(alert->text));
    Tuple *kind = dict_find(iter, MESSAGE_KEY_A_KIND);
    alert->kind = kind ? kind->value->int32 : ALERT_LIVE;
    if (i != count - 1) {
      return;
    }
  }
  s_alert_count = count;
  prv_reload();
}

static void prv_inbox(DictionaryIterator *iter, void *context) {
  Tuple *alert_total = dict_find(iter, MESSAGE_KEY_A_TOTAL);
  if (alert_total) {
    prv_alert_inbox(iter, alert_total);
    return;
  }
  Tuple *detail = dict_find(iter, MESSAGE_KEY_DETAIL);
  if (detail) {
    Tuple *list = dict_find(iter, MESSAGE_KEY_DETAIL_LIST);
    if (s_detail_window && list && strcmp(detail->value->cstring, s_detail_key) == 0) {
      prv_read_detail(list->value->cstring);
      menu_layer_reload_data(s_detail_menu);
    }
    return;
  }
  Tuple *total = dict_find(iter, MESSAGE_KEY_TOTAL);
  Tuple *index = dict_find(iter, MESSAGE_KEY_INDEX);
  if (!total) {
    return;
  }
  prv_cancel_loading_timer();
  if (s_timeout_shown && s_text_window) {
    window_stack_remove(s_text_window, true);
  }
  prv_copy(iter, MESSAGE_KEY_STATUS, s_status, sizeof(s_status));
  int count = total->value->int32 < MAX_ROWS ? total->value->int32 : MAX_ROWS;
  Tuple *rows = dict_find(iter, MESSAGE_KEY_ROWS);
  if (index && rows) {
    if (prv_read_rows(rows->value->cstring, index->value->int32) < count) {
      return;
    }
  }
  s_count = count;
  s_loading = false;
  Tuple *text_size = dict_find(iter, MESSAGE_KEY_TEXT_SIZE);
  if (text_size) {
    persist_write_int(PERSIST_TEXT_SIZE, text_size->value->int32);
    prv_size_changed();
  }
  Tuple *locating = dict_find(iter, MESSAGE_KEY_LOCATING);
  if (locating) {
    s_locating = locating->value->int32;
  }
  Tuple *age = dict_find(iter, MESSAGE_KEY_AGE);
  if (age) {
    s_updated = time(NULL) - age->value->int32;
    Tuple *located_age = dict_find(iter, MESSAGE_KEY_LOC_AGE);
    s_located = located_age ? time(NULL) - located_age->value->int32 : 0;
    prv_updated_changed();
  }
  prv_reload();
}

static __attribute__((noinline)) void prv_save_rows(void) {
  static char text[PERSIST_ROWS_MAX];
  int used = 0;
  for (int i = 0; i < s_count; i++) {
    const Row *row = &s_rows[i];
    char mins[24] = "";
    for (int m = 0; m < row->num_mins; m++) {
      char token[8];
      prv_format_min(row->mins[m], token, sizeof(token));
      size_t len = strlen(mins);
      snprintf(mins + len, sizeof(mins) - len, m ? ",%s" : "%s", token);
    }
    char line[224];
    int len = snprintf(line, sizeof(line), "%s\t%s\t%d\t%s\t%s\t%s\n", row->station, row->detail,
                       row->walk, row->route, row->dir, mins);
    if (used + len >= PERSIST_ROWS_MAX) {
      break;
    }
    memcpy(text + used, line, len);
    used += len;
  }
  for (int offset = 0; offset < used; offset += PERSIST_DATA_MAX_LENGTH) {
    int chunk = used - offset < PERSIST_DATA_MAX_LENGTH ? used - offset : PERSIST_DATA_MAX_LENGTH;
    persist_write_data(PERSIST_ROWS + offset / PERSIST_DATA_MAX_LENGTH, text + offset, chunk);
  }
  persist_write_int(PERSIST_ROWS_LENGTH, used);
  persist_write_int(PERSIST_SAVED_AT, time(NULL));
  persist_write_int(PERSIST_UPDATED, s_updated);
}

static __attribute__((noinline)) void prv_load_rows(void) {
  int elapsed = time(NULL) - persist_read_int(PERSIST_SAVED_AT);
  int length = persist_read_int(PERSIST_ROWS_LENGTH);
  if (elapsed < 0 || elapsed > CACHE_S || length <= 0 || length >= PERSIST_ROWS_MAX) {
    return;
  }
  static char text[PERSIST_ROWS_MAX];
  for (int offset = 0; offset < length; offset += PERSIST_DATA_MAX_LENGTH) {
    persist_read_data(PERSIST_ROWS + offset / PERSIST_DATA_MAX_LENGTH, text + offset, PERSIST_DATA_MAX_LENGTH);
  }
  text[length] = '\0';
  int count = prv_read_rows(text, 0);
  int kept = 0;
  for (int i = 0; i < count; i++) {
    Row row = s_rows[i];
    int n = 0;
    for (int m = 0; m < row.num_mins; m++) {
      int16_t v = row.mins[m];
      if (v == MIN_DLY) {
        row.mins[n++] = v;
      } else if (v == MIN_ARR || v == MIN_BRD) {
        if (elapsed < 60) {
          row.mins[n++] = v;
        }
      } else if (v >= elapsed / 60) {
        row.mins[n++] = v - elapsed / 60;
      }
    }
    row.num_mins = n;
    if (n) {
      s_rows[kept++] = row;
    }
  }
  s_count = kept;
  s_updated = persist_read_int(PERSIST_UPDATED);
  prv_build();
}

static void prv_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  s_menu = menu_layer_create(layer_get_bounds(root));
  menu_layer_set_callbacks(s_menu, NULL, (MenuLayerCallbacks) {
    .get_num_rows = prv_num_rows,
    .get_cell_height = prv_row_height,
    .draw_row = prv_draw_row,
    .select_click = prv_select,
  });
  menu_layer_set_highlight_colors(s_menu, GColorBlack, GColorWhite);
  window_set_click_config_provider(window, prv_click_config);
  layer_add_child(root, menu_layer_get_layer(s_menu));
  prv_select_first_train();
}

static void prv_window_unload(Window *window) {
  prv_cancel_loading_timer();
  menu_layer_destroy(s_menu);
  s_menu = NULL;
}

int main(void) {
  prv_size_changed();
  s_window = window_create();
  window_set_window_handlers(s_window, (WindowHandlers) {
    .load = prv_window_load,
    .unload = prv_window_unload,
  });
  prv_load_rows();
  window_stack_push(s_window, true);
  if (s_loading && !s_count) {
    s_loading_timer = app_timer_register(LOADING_TIMEOUT_MS, prv_loading_timeout, NULL);
  }
  app_message_register_inbox_received(prv_inbox);
  app_message_open(1024, 256);
  prv_updated_changed();
  app_event_loop();
  if (!s_loading) {
    prv_save_rows();
  }
  window_destroy(s_window);
}
