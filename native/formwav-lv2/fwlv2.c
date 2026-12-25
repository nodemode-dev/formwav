/*
 * fwlv2: formwav's LV2 plugin host (AU-27).
 *
 * Follows lilv's lv2apply (Copyright 2007-2019 David Robillard, ISC licence) in what the two share: each port's value
 * starts at its default (from its range, NaN taken as 0), control values are set by symbol (or here also by index),
 * a mono file is spread round-robin over the plugin's inputs, and with --block 1 the plugin runs a frame at a time as
 * lv2apply's does. Altered and extended for formwav: blocks of frames (1024 by default), a mono plugin run once per
 * channel of a wider file, a tail of silence after the file (for reverbs and delays), atom ports given empty
 * sequences, CV ports as controls at audio rate, the URID map, options and bounded block length many plugins require
 * (lv2apply gives none), a worker run
 * in step for the synths that load in the background, and notes played on an instrument as MIDI events; a plugin
 * needing a feature or a port type not provided here is refused with the reason, never loaded half-supported.
 *
 *   fwlv2 list                                                        every LV2 plugin found, as JSON
 *   fwlv2 run <uri> <in.wav> <out.wav> [--block N] [--tail S] [port=value ...]   port: a symbol or an index
 *   fwlv2 instrument <uri> <notes.txt> <out.wav> [rate] [seconds] [port=value ...]   notes: start length key velocity
 *   fwlv2 live <effect|instrument> <uri> <rate> [port=value ...]      blocks over standard input and output (v2.39.0)
 */
#include <lilv/lilv.h>
#include <lv2/atom/atom.h>
#include <lv2/buf-size/buf-size.h>
#include <lv2/core/lv2.h>
#include <lv2/midi/midi.h>
#include <lv2/options/options.h>
#include <lv2/state/state.h>
#include <lv2/urid/urid.h>
#include <lv2/worker/worker.h>
#include <sndfile.h>

#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif
#include <stdlib.h>
#include <string.h>

#define KX_EXTERNAL_UI_WIDGET "http://kxstudio.sf.net/ns/lv2ext/external-ui#Widget"
#define KX_EXTERNAL_UI_HOST "http://kxstudio.sf.net/ns/lv2ext/external-ui#Host"
#define LV2_EXTERNAL_UI_WIDGET "http://lv2plug.in/ns/extensions/ui#external"
#define LV2_EXTERNAL_UI_HOST "http://lv2plug.in/ns/extensions/ui#externalHost"

/* ---- the URID map: a growing table, ids from 1 ---- */
static char **uri_table = NULL;
static uint32_t uri_count = 0;

static LV2_URID map_uri(LV2_URID_Map_Handle handle, const char *uri) {
    (void)handle;
    for (uint32_t i = 0; i < uri_count; ++i)
        if (!strcmp(uri_table[i], uri)) return i + 1;
    uri_table = (char **)realloc(uri_table, (uri_count + 1) * sizeof(char *));
    uri_table[uri_count] = strdup(uri);
    return ++uri_count;
}

static const char *unmap_uri(LV2_URID_Unmap_Handle handle, LV2_URID urid) {
    (void)handle;
    return (urid >= 1 && urid <= uri_count) ? uri_table[urid - 1] : NULL;
}

static LV2_URID_Map urid_map = {NULL, map_uri};
static LV2_URID_Unmap urid_unmap = {NULL, unmap_uri};
#define ATOM_CAPACITY 8192
static int32_t min_block = 1, max_block = 1024, nominal_block = 1024, sequence_size = ATOM_CAPACITY;
static LV2_Options_Option options[5];
static LV2_Feature f_map = {LV2_URID__map, &urid_map};
static LV2_Feature f_unmap = {LV2_URID__unmap, &urid_unmap};
static LV2_Feature f_options = {LV2_OPTIONS__options, options};
static LV2_Feature f_bounded = {LV2_BUF_SIZE__boundedBlockLength, NULL};
static LV2_Feature f_fixed = {LV2_BUF_SIZE__fixedBlockLength, NULL};
static LV2_Feature f_pow2 = {LV2_BUF_SIZE__powerOf2BlockLength, NULL};

/* The worker, run in step: offline there is no audio thread to keep free, so work a plugin schedules is done at once
   (as hosts do when exporting), and its responses are handed back after the run that scheduled it. `worker.inst` is
   the instance about to run. */
typedef struct {
    LilvInstance *inst;
    const LV2_Worker_Interface *iface;
    uint8_t queue[65536];
    uint32_t used;
} Worker;
static Worker worker;

static LV2_Worker_Status respond(LV2_Worker_Respond_Handle handle, uint32_t size, const void *data) {
    Worker *w = handle;
    if (w->used + sizeof(uint32_t) + size > sizeof w->queue) return LV2_WORKER_ERR_NO_SPACE;
    memcpy(w->queue + w->used, &size, sizeof(uint32_t));
    memcpy(w->queue + w->used + sizeof(uint32_t), data, size);
    w->used += (uint32_t)sizeof(uint32_t) + size;
    return LV2_WORKER_SUCCESS;
}

static LV2_Worker_Status schedule_work(LV2_Worker_Schedule_Handle handle, uint32_t size, const void *data) {
    Worker *w = handle;
    if (!w->inst || !w->iface || !w->iface->work) return LV2_WORKER_ERR_UNKNOWN;
    return w->iface->work(lilv_instance_get_handle(w->inst), respond, w, size, data);
}

/* `inst` runs next: its worker interface looked up, the queue empty. */
static void worker_for(LilvInstance *inst) {
    worker.inst = inst;
    worker.iface = (const LV2_Worker_Interface *)lilv_instance_get_extension_data(inst, LV2_WORKER__interface);
    worker.used = 0;
}

/* After a run: the responses to the work it scheduled, then the end of the run. */
static void worker_after_run(void) {
    if (!worker.inst || !worker.iface) return;
    LV2_Handle h = lilv_instance_get_handle(worker.inst);
    for (uint32_t at = 0; at + sizeof(uint32_t) <= worker.used;) {
        uint32_t size;
        memcpy(&size, worker.queue + at, sizeof(uint32_t));
        if (worker.iface->work_response) worker.iface->work_response(h, size, worker.queue + at + sizeof(uint32_t));
        at += (uint32_t)sizeof(uint32_t) + size;
    }
    worker.used = 0;
    if (worker.iface->end_run) worker.iface->end_run(h);
}

static LV2_Worker_Schedule schedule = {&worker, schedule_work};
static LV2_Feature f_schedule = {LV2_WORKER__schedule, &schedule};
static const LV2_Feature *features[] = {&f_map, &f_unmap, &f_options, &f_bounded, &f_schedule, NULL};
static const LV2_Feature *fixed_features[] = {&f_map, &f_unmap, &f_options, &f_bounded, &f_fixed, &f_pow2, &f_schedule, NULL};
static const char *provided[] = {LV2_URID__map, LV2_URID__unmap, LV2_OPTIONS__options, LV2_BUF_SIZE__boundedBlockLength, LV2_BUF_SIZE__fixedBlockLength, LV2_BUF_SIZE__powerOf2BlockLength, LV2_WORKER__schedule, NULL};

static void set_options(void) {
    LV2_URID atom_int = map_uri(NULL, LV2_ATOM__Int);
    options[0] = (LV2_Options_Option){LV2_OPTIONS_INSTANCE, 0, map_uri(NULL, LV2_BUF_SIZE__minBlockLength), sizeof(int32_t), atom_int, &min_block};
    options[1] = (LV2_Options_Option){LV2_OPTIONS_INSTANCE, 0, map_uri(NULL, LV2_BUF_SIZE__maxBlockLength), sizeof(int32_t), atom_int, &max_block};
    options[2] = (LV2_Options_Option){LV2_OPTIONS_INSTANCE, 0, map_uri(NULL, LV2_BUF_SIZE__nominalBlockLength), sizeof(int32_t), atom_int, &nominal_block};
    options[3] = (LV2_Options_Option){LV2_OPTIONS_INSTANCE, 0, map_uri(NULL, LV2_BUF_SIZE__sequenceSize), sizeof(int32_t), atom_int, &sequence_size};
    options[4] = (LV2_Options_Option){LV2_OPTIONS_INSTANCE, 0, 0, 0, 0, NULL};
}

/* Whether the plugin asks to be run with one block length every time (fixed, or a power of two). Such a plugin runs
   only whole blocks of a power-of-two length, the last one padded with silence, and is offered both features. */
static bool wants_fixed(LilvWorld *w, const LilvPlugin *p) {
    LilvNode *fixed = lilv_new_uri(w, LV2_BUF_SIZE__fixedBlockLength), *pow2 = lilv_new_uri(w, LV2_BUF_SIZE__powerOf2BlockLength);
    bool yes = lilv_plugin_has_feature(p, fixed) || lilv_plugin_has_feature(p, pow2);
    lilv_node_free(fixed);
    lilv_node_free(pow2);
    return yes;
}

static int pow2_at_least(int n) {
    int b = 1;
    while (b < n && b < 65536) b <<= 1;
    return b;
}

/* The options a run is told (any length up to `block`, or exactly `block` for a plugin that runs fixed blocks) and
   the features it is instantiated with. */
static const LV2_Feature *const *blocks_for(bool fixed, int block) {
    min_block = fixed ? block : 1;
    max_block = block;
    nominal_block = block;
    set_options();
    return fixed ? fixed_features : features;
}

/* ---- JSON ---- */
static void js(const char *s) {
    putchar('"');
    for (; s && *s; ++s) {
        unsigned char c = (unsigned char)*s;
        if (c == '"' || c == '\\') printf("\\%c", c);
        else if (c == '\n') printf("\\n");
        else if (c < 0x20) printf("\\u%04x", c);
        else putchar(c);
    }
    putchar('"');
}

static void num(double v) {
    if (isnan(v) || isinf(v)) printf("null");
    else printf("%.9g", v);
}

/* ---- ports ---- */
typedef enum { CONTROL_IN, CONTROL_OUT, AUDIO_IN, AUDIO_OUT, ATOM_IN, ATOM_OUT, CV_IN, CV_OUT, OPTIONAL_PORT, UNSUPPORTED } Kind;

typedef struct {
    LilvNode *input, *output, *audio, *control, *atom, *cv, *optional, *integer, *toggled;
} Uris;

/* A CV port is a control at audio rate: an input gets a block holding its value in every frame, set like a control
   input's, and an output gets a block the plugin writes and nothing reads. */
static float *cv_block(int block, float value) {
    float *buf = malloc((size_t)block * sizeof(float));
    for (int f = 0; f < block; ++f) buf[f] = value;
    return buf;
}

/* The CV input blocks of the one instance live and edit host, by port index, so a value the editor writes or a saved
   state restores reaches every frame of the block, not only the value read at connection. */
static float **cv_inputs = NULL;
static uint32_t cv_ports = 0;
static int cv_frames = 0;

static float *cv_input(uint32_t port, uint32_t n, int block, float value) {
    if (cv_ports < n) {
        cv_inputs = realloc(cv_inputs, n * sizeof(float *));
        for (uint32_t i = cv_ports; i < n; ++i) cv_inputs[i] = NULL;
        cv_ports = n;
    }
    cv_frames = block;
    return cv_inputs[port] = cv_block(block, value);
}

static void cv_set(uint32_t port, float value) {
    if (port >= cv_ports || !cv_inputs[port]) return;
    for (int f = 0; f < cv_frames; ++f) cv_inputs[port][f] = value;
}

static bool is_input(Kind k) {
    return k == CONTROL_IN || k == CV_IN;
}

static Uris uris_for(LilvWorld *w) {
    Uris u;
    u.input = lilv_new_uri(w, LV2_CORE__InputPort);
    u.output = lilv_new_uri(w, LV2_CORE__OutputPort);
    u.audio = lilv_new_uri(w, LV2_CORE__AudioPort);
    u.control = lilv_new_uri(w, LV2_CORE__ControlPort);
    u.atom = lilv_new_uri(w, LV2_ATOM__AtomPort);
    u.cv = lilv_new_uri(w, LV2_CORE__CVPort);
    u.optional = lilv_new_uri(w, LV2_CORE__connectionOptional);
    u.integer = lilv_new_uri(w, LV2_CORE__integer);
    u.toggled = lilv_new_uri(w, LV2_CORE__toggled);
    return u;
}

static Kind kind_of(const LilvPlugin *p, const LilvPort *port, const Uris *u) {
    bool in = lilv_port_is_a(p, port, u->input), out = lilv_port_is_a(p, port, u->output);
    if (lilv_port_is_a(p, port, u->control)) return in ? CONTROL_IN : out ? CONTROL_OUT : UNSUPPORTED;
    if (lilv_port_is_a(p, port, u->audio)) return in ? AUDIO_IN : out ? AUDIO_OUT : UNSUPPORTED;
    if (lilv_port_is_a(p, port, u->atom)) return in ? ATOM_IN : out ? ATOM_OUT : UNSUPPORTED;
    if (lilv_port_is_a(p, port, u->cv)) return in ? CV_IN : out ? CV_OUT : UNSUPPORTED;
    if (lilv_port_has_property(p, port, u->optional)) return OPTIONAL_PORT;
    return UNSUPPORTED;
}

/* Why the plugin cannot be hosted here, or NULL: a required feature not provided, or a port of a kind not handled. */
static const char *refusal(const LilvPlugin *p, const Uris *u, char *why, size_t len) {
    LilvNodes *req = lilv_plugin_get_required_features(p);
    LILV_FOREACH (nodes, i, req) {
        const char *f = lilv_node_as_uri(lilv_nodes_get(req, i));
        bool ok = false;
        for (int k = 0; provided[k]; ++k) ok = ok || !strcmp(provided[k], f);
        if (!ok) {
            snprintf(why, len, "needs the host feature %s", f);
            lilv_nodes_free(req);
            return why;
        }
    }
    lilv_nodes_free(req);
    uint32_t n = lilv_plugin_get_num_ports(p);
    for (uint32_t i = 0; i < n; ++i) {
        if (kind_of(p, lilv_plugin_get_port_by_index(p, i), u) == UNSUPPORTED) {
            snprintf(why, len, "port %u is of a kind formwav does not host", i);
            return why;
        }
    }
    return NULL;
}

static int list(void) {
    LilvWorld *world = lilv_world_new();
    lilv_world_load_all(world);
    Uris u = uris_for(world);
    const LilvPlugins *plugins = lilv_world_get_all_plugins(world);
    printf("[");
    bool first = true;
    LILV_FOREACH (plugins, it, plugins) {
        const LilvPlugin *p = lilv_plugins_get(plugins, it);
        LilvNode *name = lilv_plugin_get_name(p);
        const LilvPluginClass *cls = lilv_plugin_get_class(p);
        uint32_t n = lilv_plugin_get_num_ports(p), ins = 0, outs = 0;
        char why[512];
        const char *refused = refusal(p, &u, why, sizeof why);
        float *mins = calloc(n, sizeof(float)), *maxs = calloc(n, sizeof(float)), *defs = calloc(n, sizeof(float));
        lilv_plugin_get_port_ranges_float(p, mins, maxs, defs);
        printf("%s\n {\"uri\": ", first ? "" : ",");
        first = false;
        js(lilv_node_as_uri(lilv_plugin_get_uri(p)));
        printf(", \"name\": ");
        js(name ? lilv_node_as_string(name) : "");
        printf(", \"class\": ");
        js(cls ? lilv_node_as_string(lilv_plugin_class_get_label(cls)) : "");
        LilvNode *author = lilv_plugin_get_author_name(p);
        printf(", \"vendor\": ");
        js(author ? lilv_node_as_string(author) : "");
        lilv_node_free(author);
        printf(", \"controls\": [");
        bool firstc = true;
        for (uint32_t i = 0; i < n; ++i) {
            const LilvPort *port = lilv_plugin_get_port_by_index(p, i);
            Kind k = kind_of(p, port, &u);
            if (k == AUDIO_IN) ++ins;
            if (k == AUDIO_OUT) ++outs;
            if (!is_input(k)) continue;
            printf("%s{\"index\": %u, \"cv\": %s, \"symbol\": ", firstc ? "" : ", ", i, k == CV_IN ? "true" : "false");
            firstc = false;
            js(lilv_node_as_string(lilv_port_get_symbol(p, port)));
            LilvNode *pname = lilv_port_get_name(p, port);
            printf(", \"name\": ");
            js(pname ? lilv_node_as_string(pname) : "");
            lilv_node_free(pname);
            printf(", \"min\": ");
            num(mins[i]);
            printf(", \"max\": ");
            num(maxs[i]);
            printf(", \"default\": ");
            num(isnan(defs[i]) ? 0.0 : defs[i]);
            printf(", \"integer\": %s, \"toggled\": %s, \"choices\": [", lilv_port_has_property(p, port, u.integer) ? "true" : "false",
                   lilv_port_has_property(p, port, u.toggled) ? "true" : "false");
            LilvScalePoints *points = lilv_port_get_scale_points(p, port);
            bool firstp = true;
            LILV_FOREACH (scale_points, sp, points) {
                const LilvScalePoint *pt = lilv_scale_points_get(points, sp);
                printf("%s{\"value\": ", firstp ? "" : ", ");
                firstp = false;
                num(lilv_node_as_float(lilv_scale_point_get_value(pt)));
                printf(", \"label\": ");
                js(lilv_node_as_string(lilv_scale_point_get_label(pt)));
                printf("}");
            }
            lilv_scale_points_free(points);
            printf("]}");
        }
        printf("], \"audio_in\": %u, \"audio_out\": %u, \"supported\": %s", ins, outs, refused ? "false" : "true");
        /* v2.39.0: whether its own editor opens here (an X11 UI, on Linux and the BSDs) */
        int editor = 0;
#if defined(__linux__) || defined(__FreeBSD__)
        LilvNode *x11ui = lilv_new_uri(world, "http://lv2plug.in/ns/extensions/ui#X11UI");
        LilvNode *kxui = lilv_new_uri(world, KX_EXTERNAL_UI_WIDGET);
        LilvNode *extui = lilv_new_uri(world, LV2_EXTERNAL_UI_WIDGET);
        LilvUIs *uis = lilv_plugin_get_uis(p);
        LILV_FOREACH (uis, k, uis) {
            const LilvUI *one = lilv_uis_get(uis, k);
            editor = editor || lilv_ui_is_a(one, x11ui) || lilv_ui_is_a(one, kxui) || lilv_ui_is_a(one, extui);
        }
        lilv_uis_free(uis);
        lilv_node_free(x11ui);
        lilv_node_free(kxui);
        lilv_node_free(extui);
#endif
        printf(", \"editor\": %s", editor ? "true" : "false");
        if (refused) {
            printf(", \"reason\": ");
            js(refused);
        }
        printf("}");
        lilv_node_free(name);
        free(mins);
        free(maxs);
        free(defs);
    }
    printf("\n]\n");
    lilv_world_free(world);
    return 0;
}

/* ---- running ---- */
typedef struct {
    LilvInstance *inst;
    float *controls;      /* one value per port (only control ports used) */
    float **audio_in;     /* per audio input: a block */
    float **audio_out;    /* per audio output: a block */
    uint8_t **atoms;      /* per port: an atom buffer, or NULL */
} Instance;

static int fail(const char *msg, const char *detail) {
    fprintf(stderr, "fwlv2: %s%s%s\n", msg, detail ? " " : "", detail ? detail : "");
    return 1;
}

static int run(int argc, char **argv) {
    const char *uri = argv[2], *in_path = argv[3], *out_path = argv[4];
    int block = 1024;
    double tail = 0.0;
    LilvWorld *world = lilv_world_new();
    lilv_world_load_all(world);
    Uris u = uris_for(world);
    LilvNode *uri_node = lilv_new_uri(world, uri);
    const LilvPlugin *p = lilv_plugins_get_by_uri(lilv_world_get_all_plugins(world), uri_node);
    lilv_node_free(uri_node);
    if (!p) return fail("no LV2 plugin", uri);
    char why[512];
    const char *refused = refusal(p, &u, why, sizeof why);
    if (refused) return fail("cannot host this plugin:", refused);
    uint32_t n = lilv_plugin_get_num_ports(p);
    Kind *kinds = calloc(n, sizeof(Kind));
    float *values = calloc(n, sizeof(float));
    lilv_plugin_get_port_ranges_float(p, NULL, NULL, values);
    uint32_t n_in = 0, n_out = 0;
    for (uint32_t i = 0; i < n; ++i) {
        kinds[i] = kind_of(p, lilv_plugin_get_port_by_index(p, i), &u);
        if (isnan(values[i])) values[i] = 0.0f; /* as lv2apply */
        if (kinds[i] == AUDIO_IN) ++n_in;
        if (kinds[i] == AUDIO_OUT) ++n_out;
    }
    for (int a = 5; a < argc; ++a) {
        if (!strcmp(argv[a], "--block") && a + 1 < argc) {
            block = atoi(argv[++a]);
            continue;
        }
        if (!strcmp(argv[a], "--tail") && a + 1 < argc) {
            tail = atof(argv[++a]);
            continue;
        }
        char *eq = strchr(argv[a], '=');
        if (!eq) continue;
        *eq = 0;
        const char *key = argv[a];
        float value = (float)atof(eq + 1);
        int index = -1;
        char *end;
        long as_num = strtol(key, &end, 10);
        if (*key && !*end) index = (int)as_num;
        else {
            LilvNode *sym = lilv_new_string(world, key);
            const LilvPort *port = lilv_plugin_get_port_by_symbol(p, sym);
            lilv_node_free(sym);
            if (port) index = (int)lilv_port_get_index(p, port);
        }
        if (index < 0 || index >= (int)n || !is_input(kinds[index])) return fail("no control input named", key);
        values[index] = value;
    }
    if (block < 1) block = 1;
    if (block > 65536) block = 65536;
    bool fixed = wants_fixed(world, p);
    if (fixed) block = pow2_at_least(block);
    if (n_in == 0) return fail("the plugin takes no audio input", NULL);

    SF_INFO info;
    memset(&info, 0, sizeof info);
    SNDFILE *in = sf_open(in_path, SFM_READ, &info);
    if (!in) return fail("cannot read", in_path);
    int C = info.channels;
    int instances, out_channels;
    if ((int)n_in == C || C == 1) {
        instances = 1; /* lv2apply's case: the inputs from the file's channels (a mono file spread round-robin) */
        out_channels = (int)n_out;
    } else if (n_in == 1 && n_out == 1) {
        instances = C; /* a mono plugin once per channel */
        out_channels = C;
    } else {
        char msg[128];
        snprintf(msg, sizeof msg, "the plugin takes %u audio inputs and the file has %d channels", n_in, C);
        sf_close(in);
        return fail(msg, NULL);
    }
    const LV2_Feature *const *feats = blocks_for(fixed, block);
    LV2_URID atom_sequence = map_uri(NULL, LV2_ATOM__Sequence), atom_chunk = map_uri(NULL, LV2_ATOM__Chunk);

    Instance *inst = calloc(instances, sizeof(Instance));
    for (int k = 0; k < instances; ++k) {
        Instance *I = &inst[k];
        I->inst = lilv_plugin_instantiate(p, info.samplerate, feats);
        if (!I->inst) {
            sf_close(in);
            return fail("the plugin would not instantiate", uri);
        }
        I->controls = calloc(n, sizeof(float));
        memcpy(I->controls, values, n * sizeof(float));
        I->audio_in = calloc(n_in, sizeof(float *));
        I->audio_out = calloc(n_out ? n_out : 1, sizeof(float *));
        I->atoms = calloc(n, sizeof(uint8_t *));
        for (uint32_t i = 0, ai = 0, ao = 0; i < n; ++i) {
            switch (kinds[i]) {
                case CONTROL_IN:
                case CONTROL_OUT:
                    lilv_instance_connect_port(I->inst, i, &I->controls[i]);
                    break;
                case AUDIO_IN:
                    I->audio_in[ai] = calloc(block, sizeof(float));
                    lilv_instance_connect_port(I->inst, i, I->audio_in[ai++]);
                    break;
                case AUDIO_OUT:
                    I->audio_out[ao] = calloc(block, sizeof(float));
                    lilv_instance_connect_port(I->inst, i, I->audio_out[ao++]);
                    break;
                case ATOM_IN:
                case ATOM_OUT:
                    /* calloc, not aligned_alloc (Windows' C runtime has none): atoms need 8-byte alignment, which
                       calloc's 16 provides */
                    I->atoms[i] = calloc(1, ATOM_CAPACITY);
                    lilv_instance_connect_port(I->inst, i, I->atoms[i]);
                    break;
                case CV_IN:
                case CV_OUT:
                    lilv_instance_connect_port(I->inst, i, cv_block(block, kinds[i] == CV_IN ? values[i] : 0.0f));
                    break;
                default:
                    lilv_instance_connect_port(I->inst, i, NULL);
            }
        }
        lilv_instance_activate(I->inst);
    }

    SF_INFO oinfo;
    memset(&oinfo, 0, sizeof oinfo);
    oinfo.samplerate = info.samplerate;
    oinfo.channels = out_channels;
    oinfo.format = SF_FORMAT_WAV | SF_FORMAT_FLOAT;
    SNDFILE *out = sf_open(out_path, SFM_WRITE, &oinfo);
    if (!out) {
        sf_close(in);
        return fail("cannot write", out_path);
    }
    float *filebuf = calloc((size_t)block * C, sizeof(float));
    float *outbuf = calloc((size_t)block * out_channels, sizeof(float));
    long tail_left = (long)llround(tail * info.samplerate);
    for (;;) {
        long frames = (long)sf_readf_float(in, filebuf, block);
        if (frames <= 0) {
            if (tail_left <= 0) break;
            frames = tail_left < block ? tail_left : block;
            memset(filebuf, 0, (size_t)frames * C * sizeof(float));
            tail_left -= frames;
        }
        for (int k = 0; k < instances; ++k) {
            Instance *I = &inst[k];
            for (long f = 0; f < frames; ++f) {
                if (instances > 1) {
                    I->audio_in[0][f] = filebuf[f * C + k];
                } else {
                    for (uint32_t c = 0; c < n_in; ++c) I->audio_in[c][f] = filebuf[f * C + (c % C)]; /* round-robin */
                }
            }
            if (fixed)
                for (uint32_t c = 0; c < n_in && frames < block; ++c) memset(I->audio_in[c] + frames, 0, (size_t)(block - frames) * sizeof(float));
            for (uint32_t i = 0; i < n; ++i) {
                if (!I->atoms[i]) continue;
                LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)I->atoms[i];
                if (kinds[i] == ATOM_IN) { /* an empty sequence */
                    seq->atom.type = atom_sequence;
                    seq->atom.size = sizeof(LV2_Atom_Sequence_Body);
                    seq->body.unit = 0;
                    seq->body.pad = 0;
                } else { /* room for the plugin to write */
                    seq->atom.type = atom_chunk;
                    seq->atom.size = ATOM_CAPACITY - sizeof(LV2_Atom);
                }
            }
            worker_for(I->inst);
            lilv_instance_run(I->inst, (uint32_t)(fixed ? block : frames));
            worker_after_run();
            for (long f = 0; f < frames; ++f) {
                if (instances > 1) outbuf[f * out_channels + k] = I->audio_out[0][f];
                else
                    for (int c = 0; c < out_channels; ++c) outbuf[f * out_channels + c] = I->audio_out[c][f];
            }
        }
        if (sf_writef_float(out, outbuf, frames) != frames) {
            sf_close(out);
            sf_close(in);
            return fail("cannot write", out_path);
        }
    }
    for (int k = 0; k < instances; ++k) {
        lilv_instance_deactivate(inst[k].inst);
        lilv_instance_free(inst[k].inst);
    }
    sf_close(out);
    sf_close(in);
    printf("{\"channels\": %d, \"rate\": %d, \"instances\": %d, \"block\": %d}\n", out_channels, info.samplerate, instances, block);
    lilv_world_free(world);
    return 0;
}

/* ---- an instrument played from notes ---- */
typedef struct {
    long frame;
    uint8_t msg[3];
} Event;

static int event_order(const void *a, const void *b) {
    const Event *x = a, *y = b;
    if (x->frame != y->frame) return x->frame < y->frame ? -1 : 1;
    return (int)(x->msg[0] & 0xF0) - (int)(y->msg[0] & 0xF0); /* a note-off (0x80) before a note-on (0x90) at one frame */
}

/* Notes (`start length key velocity` lines, in frames) played on an LV2 instrument: its first atom input takes them
   as MIDI events, its first two audio outputs (one spread to both) are written as a stereo float WAV of `seconds`
   (at least to the last note-off). */
static int instrument(int argc, char **argv) {
    const char *uri = argv[2], *notes_path = argv[3], *out_path = argv[4];
    int rate = argc > 5 ? atoi(argv[5]) : 48000;
    double seconds = argc > 6 ? atof(argv[6]) : 0.0;
    const int block = 1024;
    if (rate < 8000 || rate > 384000) return fail("no usable sample rate", argc > 5 ? argv[5] : NULL);
    LilvWorld *world = lilv_world_new();
    lilv_world_load_all(world);
    Uris u = uris_for(world);
    LilvNode *uri_node = lilv_new_uri(world, uri);
    const LilvPlugin *p = lilv_plugins_get_by_uri(lilv_world_get_all_plugins(world), uri_node);
    lilv_node_free(uri_node);
    if (!p) return fail("no LV2 plugin", uri);
    char why[512];
    const char *refused = refusal(p, &u, why, sizeof why);
    if (refused) return fail("cannot host this plugin:", refused);
    uint32_t n = lilv_plugin_get_num_ports(p);
    Kind *kinds = calloc(n, sizeof(Kind));
    float *values = calloc(n, sizeof(float));
    lilv_plugin_get_port_ranges_float(p, NULL, NULL, values);
    uint32_t n_out = 0;
    int midi_port = -1;
    for (uint32_t i = 0; i < n; ++i) {
        kinds[i] = kind_of(p, lilv_plugin_get_port_by_index(p, i), &u);
        if (isnan(values[i])) values[i] = 0.0f;
        if (kinds[i] == AUDIO_OUT) ++n_out;
        if (kinds[i] == ATOM_IN && midi_port < 0) midi_port = (int)i;
    }
    if (midi_port < 0) return fail("the plugin takes no MIDI (it has no atom input)", uri);
    if (n_out == 0) return fail("the plugin has no audio output", uri);
    for (int a = 7; a < argc; ++a) {
        char *eq = strchr(argv[a], '=');
        if (!eq) continue;
        *eq = 0;
        char *end;
        long index = strtol(argv[a], &end, 10);
        if (*end) {
            LilvNode *sym = lilv_new_string(world, argv[a]);
            const LilvPort *port = lilv_plugin_get_port_by_symbol(p, sym);
            lilv_node_free(sym);
            index = port ? (long)lilv_port_get_index(p, port) : -1;
        }
        if (index < 0 || index >= (long)n || !is_input(kinds[index])) return fail("no control input named", argv[a]);
        values[index] = (float)atof(eq + 1);
    }

    FILE *nf = fopen(notes_path, "r");
    if (!nf) return fail("cannot read", notes_path);
    size_t cap = 256, count = 0;
    Event *events = malloc(cap * sizeof(Event));
    long start, length, last = 0;
    int key, velocity;
    while (fscanf(nf, "%ld %ld %d %d", &start, &length, &key, &velocity) == 4) {
        if (start < 0 || length < 1 || key < 0 || key > 127) continue;
        if (velocity < 1) velocity = 1;
        if (velocity > 127) velocity = 127;
        if (count + 2 > cap) {
            cap *= 2;
            events = realloc(events, cap * sizeof(Event));
        }
        events[count++] = (Event){start, {0x90, (uint8_t)key, (uint8_t)velocity}};
        events[count++] = (Event){start + length, {0x80, (uint8_t)key, 0}};
        if (start + length > last) last = start + length;
    }
    fclose(nf);
    qsort(events, count, sizeof(Event), event_order);
    long total = (long)llround(seconds * rate);
    if (total < last) total = last;
    if (total < 1) total = 1;

    bool fixed = wants_fixed(world, p);
    const LV2_Feature *const *feats = blocks_for(fixed, block);
    LV2_URID atom_sequence = map_uri(NULL, LV2_ATOM__Sequence), atom_chunk = map_uri(NULL, LV2_ATOM__Chunk);
    LV2_URID midi_event = map_uri(NULL, LV2_MIDI__MidiEvent);
    LilvInstance *inst = lilv_plugin_instantiate(p, rate, feats);
    if (!inst) return fail("the plugin would not instantiate", uri);
    float *controls = calloc(n, sizeof(float));
    memcpy(controls, values, n * sizeof(float));
    float **outs = calloc(n_out, sizeof(float *));
    uint8_t **atoms = calloc(n, sizeof(uint8_t *));
    for (uint32_t i = 0, ao = 0; i < n; ++i) {
        switch (kinds[i]) {
            case CONTROL_IN:
            case CONTROL_OUT:
                lilv_instance_connect_port(inst, i, &controls[i]);
                break;
            case AUDIO_IN: /* an instrument with an audio input hears silence there */
            case AUDIO_OUT:
                if (kinds[i] == AUDIO_OUT) {
                    outs[ao] = calloc(block, sizeof(float));
                    lilv_instance_connect_port(inst, i, outs[ao++]);
                } else {
                    float *silence = calloc(block, sizeof(float));
                    lilv_instance_connect_port(inst, i, silence);
                }
                break;
            case ATOM_IN:
            case ATOM_OUT:
                atoms[i] = calloc(1, ATOM_CAPACITY);
                lilv_instance_connect_port(inst, i, atoms[i]);
                break;
            case CV_IN:
            case CV_OUT:
                lilv_instance_connect_port(inst, i, cv_block(block, kinds[i] == CV_IN ? values[i] : 0.0f));
                break;
            default:
                lilv_instance_connect_port(inst, i, NULL);
        }
    }
    lilv_instance_activate(inst);
    SF_INFO oinfo;
    memset(&oinfo, 0, sizeof oinfo);
    oinfo.samplerate = rate;
    oinfo.channels = 2;
    oinfo.format = SF_FORMAT_WAV | SF_FORMAT_FLOAT;
    SNDFILE *out = sf_open(out_path, SFM_WRITE, &oinfo);
    if (!out) return fail("cannot write", out_path);
    float *outbuf = calloc((size_t)block * 2, sizeof(float));
    size_t next = 0;
    for (long pos = 0; pos < total; pos += block) {
        long frames = total - pos < block ? total - pos : block;
        for (uint32_t i = 0; i < n; ++i) {
            if (!atoms[i]) continue;
            LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)atoms[i];
            if (kinds[i] == ATOM_IN) {
                seq->atom.type = atom_sequence;
                seq->atom.size = sizeof(LV2_Atom_Sequence_Body);
                seq->body.unit = 0;
                seq->body.pad = 0;
            } else {
                seq->atom.type = atom_chunk;
                seq->atom.size = ATOM_CAPACITY - sizeof(LV2_Atom);
            }
        }
        LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)atoms[midi_port];
        while (next < count && events[next].frame < pos + frames) {
            /* an event: its frame in the block, then a three-byte MIDI atom, padded to 8 bytes */
            uint32_t room = ATOM_CAPACITY - sizeof(LV2_Atom) - seq->atom.size;
            uint32_t need = (uint32_t)(sizeof(LV2_Atom_Event) + 8);
            if (need > room) break; /* the rest wait for the next block */
            LV2_Atom_Event *ev = (LV2_Atom_Event *)((uint8_t *)LV2_ATOM_BODY(&seq->atom) + seq->atom.size);
            ev->time.frames = events[next].frame - pos;
            ev->body.type = midi_event;
            ev->body.size = 3;
            memcpy(LV2_ATOM_BODY(&ev->body), events[next].msg, 3);
            seq->atom.size += need;
            ++next;
        }
        worker_for(inst);
        lilv_instance_run(inst, (uint32_t)(fixed ? block : frames));
        worker_after_run();
        for (long f = 0; f < frames; ++f) {
            outbuf[f * 2] = outs[0][f];
            outbuf[f * 2 + 1] = outs[n_out > 1 ? 1 : 0][f];
        }
        if (sf_writef_float(out, outbuf, frames) != frames) {
            sf_close(out);
            return fail("cannot write", out_path);
        }
    }
    lilv_instance_deactivate(inst);
    lilv_instance_free(inst);
    sf_close(out);
    printf("{\"frames\": %ld, \"rate\": %d, \"channels\": 2, \"notes\": %zu}\n", total, rate, count / 2);
    lilv_world_free(world);
    return 0;
}

/* ---- v2.39.0: a plugin's saved state (LV2 state: its control inputs and what its state interface keeps), as text ---- */
typedef struct {
    LilvWorld *world;
    const LilvPlugin *plugin;
    float *controls;
    const Kind *kinds;
    uint32_t n;
    LV2_URID atom_float;
} PortCtx;

static long port_of(PortCtx *c, const char *symbol) {
    LilvNode *sym = lilv_new_string(c->world, symbol);
    const LilvPort *port = lilv_plugin_get_port_by_symbol(c->plugin, sym);
    lilv_node_free(sym);
    return port ? (long)lilv_port_get_index(c->plugin, port) : -1;
}

static void set_port(const char *symbol, void *user, const void *value, uint32_t size, uint32_t type) {
    PortCtx *c = user;
    long i = port_of(c, symbol);
    if (i < 0 || (uint32_t)i >= c->n || !is_input(c->kinds[i]) || size != sizeof(float) || type != c->atom_float) return;
    c->controls[i] = *(const float *)value;
    if (c->kinds[i] == CV_IN) cv_set((uint32_t)i, c->controls[i]);
}

static const void *get_port(const char *symbol, void *user, uint32_t *size, uint32_t *type) {
    PortCtx *c = user;
    long i = port_of(c, symbol);
    if (i < 0 || (uint32_t)i >= c->n || !is_input(c->kinds[i])) return NULL;
    *size = sizeof(float);
    *type = c->atom_float;
    return &c->controls[i];
}

/* Restores a saved state (`@file`, its text) into a running instance; 0 when it would not parse. */
static int restore_state(PortCtx *c, LilvInstance *inst, const char *file) {
    FILE *f = fopen(file, "rb");
    if (!f) return 0;
    fseek(f, 0, SEEK_END);
    long len = ftell(f);
    fseek(f, 0, SEEK_SET);
    char *text = calloc((size_t)len + 1, 1);
    size_t got = fread(text, 1, (size_t)len, f);
    fclose(f);
    text[got] = 0;
    LilvState *state = lilv_state_new_from_string(c->world, &urid_map, text);
    free(text);
    if (!state) return 0;
    lilv_state_restore(state, inst, set_port, c, 0, features);
    lilv_state_free(state);
    return 1;
}

/* The instance's state as text (lilv's Turtle), or NULL; free with lilv_free(). */
static char *save_state(PortCtx *c, LilvInstance *inst) {
    LilvState *state = lilv_state_new_from_instance(c->plugin, inst, &urid_map, NULL, NULL, NULL, NULL, get_port, c, LV2_STATE_IS_POD | LV2_STATE_IS_PORTABLE, features);
    if (!state) return NULL;
    char *text = lilv_state_to_string(c->world, &urid_map, &urid_unmap, state, "urn:formwav:state", NULL);
    lilv_state_free(state);
    return text;
}

/* v2.39.0: a plugin hosted live for the engine, block by block over standard input and output (the protocol is in
   native/HASHOUT_LOG.md, #live-helper): an effect's first two audio inputs take the block, an instrument's first atom
   input takes its MIDI events, and its first two audio outputs (one spread to both) answer. A mono effect runs twice,
   once a channel, as `run` applies one to a clip. */
/* v2.48.0, issue #59: the plugin's own editor opened on this live instance (Linux and the BSDs; defined with the X11
   editor below), turned between blocks; the engine's control messages open and close it. */
#define LIVE_CONTROL 0xFFFFFF00u
/* QT_QPA_PLATFORM=offscreen set here for the DSP library (not given by the app), taken back before an editor loads */
static int qt_offscreen_ours = 0;
static int live_ui_is_open(void);
static const char *live_ui_open(LilvWorld *world, const LilvPlugin *p, LilvInstance *inst, PortCtx *ctx, float *controls, const Kind *kinds, uint32_t n, uint8_t **atoms, int rate);
static int live_ui_turn(void);
static int live_ui_due(void);
static void live_ui_close(void);
static void live_ui_before(uint8_t **atoms);
static void live_ui_after(void);
static int input_waiting(int ms);

#if defined(__linux__) || defined(__FreeBSD__)
#include <errno.h>
#include <unistd.h>
/* read straight from the descriptor: stdio's buffer would hide a waiting block from input_waiting's poll; a read a
   signal interrupts (an editor's toolkit installs handlers) is tried again */
static int read_all(void *buf, size_t size) {
    uint8_t *at = buf;
    while (size) {
        ssize_t got = read(0, at, size);
        if (got < 0 && errno == EINTR) continue;
        if (got <= 0) return 0;
        at += got;
        size -= (size_t)got;
    }
    return 1;
}
#else
static int read_all(void *buf, size_t size) {
    return size == 0 || fread(buf, 1, size, stdin) == size;
}
#endif

static void answer(int32_t code, const char *text, size_t len) {
    uint32_t l = (uint32_t)len;
    fwrite(&code, 4, 1, stdout);
    fwrite(&l, 4, 1, stdout);
    if (len) fwrite(text, 1, len, stdout);
    fflush(stdout);
}

typedef struct {
    uint32_t at;
    uint8_t msg[3];
} LiveEvent;

#define LIVE_FIXED 512
#define LIVE_PENDING 4096

/* One run over `frames` frames already in the inputs: the atom inputs emptied and the outputs given room, then the
   events (times inside the run) on the MIDI input. types: the sequence, chunk and MIDI event URIDs. */
static void live_run(LilvInstance *inst, uint8_t **atoms, const Kind *kinds, uint32_t n, int midi_port, const LiveEvent *events, uint32_t count, uint32_t frames, const LV2_URID *types) {
    for (uint32_t i = 0; i < n; ++i) {
        if (!atoms[i]) continue;
        LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)atoms[i];
        seq->atom.type = kinds[i] == ATOM_IN ? types[0] : types[1];
        seq->atom.size = kinds[i] == ATOM_IN ? sizeof(LV2_Atom_Sequence_Body) : ATOM_CAPACITY - sizeof(LV2_Atom);
        seq->body.unit = 0;
        seq->body.pad = 0;
    }
    live_ui_before(atoms);
    if (midi_port >= 0) {
        LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)atoms[midi_port];
        for (uint32_t e = 0; e < count; ++e) {
            uint32_t room = ATOM_CAPACITY - sizeof(LV2_Atom) - seq->atom.size;
            uint32_t need = (uint32_t)(sizeof(LV2_Atom_Event) + 8);
            if (need > room) break;
            LV2_Atom_Event *ev = (LV2_Atom_Event *)((uint8_t *)LV2_ATOM_BODY(&seq->atom) + seq->atom.size);
            ev->time.frames = events[e].at < frames ? events[e].at : frames - 1;
            ev->body.type = types[2];
            ev->body.size = 3;
            memcpy(LV2_ATOM_BODY(&ev->body), events[e].msg, 3);
            seq->atom.size += need;
        }
    }
    worker_for(inst);
    lilv_instance_run(inst, frames);
    worker_after_run();
    live_ui_after();
}

/* v2.49.2: a mono effect's second instance, for the right channel: the first one's control and CV inputs, so what is set
   on that one is heard on both, and buffers of its own for the rest. */
typedef struct {
    LilvInstance *inst;
    float *controls, *out;
    uint8_t **atoms;
} Twin;

static Twin twin_for(const LilvPlugin *p, int rate, const LV2_Feature *const *feats, int block, float *controls, const Kind *kinds, uint32_t n, float *in) {
    Twin t = {lilv_plugin_instantiate(p, rate, feats), calloc(n, sizeof(float)), calloc(block, sizeof(float)), calloc(n, sizeof(uint8_t *))};
    if (!t.inst) return t;
    for (uint32_t i = 0; i < n; ++i) {
        void *to = NULL;
        switch (kinds[i]) {
            case CONTROL_IN: to = &controls[i]; break;
            case CONTROL_OUT: to = &t.controls[i]; break;
            case AUDIO_IN: to = in; break;
            case AUDIO_OUT: to = t.out; break;
            case ATOM_IN:
            case ATOM_OUT: to = t.atoms[i] = calloc(1, ATOM_CAPACITY); break;
            case CV_IN: to = cv_inputs[i]; break;
            case CV_OUT: to = cv_block(block, 0.0f); break;
            default: break;
        }
        lilv_instance_connect_port(t.inst, i, to);
    }
    return t;
}

/* The second instance's run, after the first one's: the same events, the editor's among them. */
static void twin_run(Twin *t, uint8_t **atoms, const Kind *kinds, uint32_t n, uint32_t frames, const LV2_URID *types) {
    if (!t->inst) return;
    for (uint32_t i = 0; i < n; ++i) {
        if (!atoms[i]) continue;
        LV2_Atom *atom = (LV2_Atom *)t->atoms[i];
        if (kinds[i] == ATOM_IN) memcpy(atom, atoms[i], sizeof(LV2_Atom) + ((LV2_Atom *)atoms[i])->size);
        else *atom = (LV2_Atom){ATOM_CAPACITY - sizeof(LV2_Atom), types[1]};
    }
    worker_for(t->inst);
    lilv_instance_run(t->inst, frames);
    worker_after_run();
}

static int live(int argc, char **argv) {
    const char *kind = argv[2], *uri = argv[3];
    int rate = atoi(argv[4]);
    int as_instrument = !strcmp(kind, "instrument");
    if (!as_instrument && strcmp(kind, "effect")) return fail("a live plugin is an effect or an instrument, not", kind);
    if (rate < 8000 || rate > 384000) return fail("no usable sample rate", argv[4]);
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    /* v2.48.0: a synth whose DSP library loads Qt gets Qt's offscreen platform, as for renders (the app no longer sets
       it for itself and every helper); its own editor gets the display back (live_ui_open) */
    if (!getenv("QT_QPA_PLATFORM")) {
#ifdef _WIN32
        _putenv_s("QT_QPA_PLATFORM", "offscreen");
#else
        setenv("QT_QPA_PLATFORM", "offscreen", 1);
        qt_offscreen_ours = 1;
#endif
    }
    const int block = 4096;
    LilvWorld *world = lilv_world_new();
    lilv_world_load_all(world);
    Uris u = uris_for(world);
    LilvNode *uri_node = lilv_new_uri(world, uri);
    const LilvPlugin *p = lilv_plugins_get_by_uri(lilv_world_get_all_plugins(world), uri_node);
    lilv_node_free(uri_node);
    if (!p) return fail("no LV2 plugin", uri);
    char why[512];
    const char *refused = refusal(p, &u, why, sizeof why);
    if (refused) return fail("cannot host this plugin:", refused);
    uint32_t n = lilv_plugin_get_num_ports(p);
    Kind *kinds = calloc(n, sizeof(Kind));
    float *values = calloc(n, sizeof(float));
    lilv_plugin_get_port_ranges_float(p, NULL, NULL, values);
    uint32_t n_in = 0, n_out = 0;
    int midi_port = -1;
    for (uint32_t i = 0; i < n; ++i) {
        kinds[i] = kind_of(p, lilv_plugin_get_port_by_index(p, i), &u);
        if (isnan(values[i])) values[i] = 0.0f;
        if (kinds[i] == AUDIO_IN) ++n_in;
        if (kinds[i] == AUDIO_OUT) ++n_out;
        if (kinds[i] == ATOM_IN && midi_port < 0) midi_port = (int)i;
    }
    if (as_instrument && midi_port < 0) return fail("the plugin takes no MIDI (it has no atom input)", uri);
    if (n_out == 0) return fail("the plugin has no audio output", uri);
    const char *state_file = NULL;
    for (int a = 5; a < argc; ++a) {
        if (argv[a][0] == '@') { /* a saved state's file */
            state_file = argv[a] + 1;
            continue;
        }
        char *eq = strchr(argv[a], '=');
        if (!eq) continue;
        *eq = 0;
        LilvNode *sym = lilv_new_string(world, argv[a]);
        const LilvPort *port = lilv_plugin_get_port_by_symbol(p, sym);
        lilv_node_free(sym);
        long index = port ? (long)lilv_port_get_index(p, port) : strtol(argv[a], NULL, 10);
        if (index >= 0 && index < (long)n && is_input(kinds[index])) values[index] = (float)atof(eq + 1);
    }
    bool fixed = wants_fixed(world, p);
    const LV2_Feature *const *feats = blocks_for(fixed, fixed ? LIVE_FIXED : block);
    LV2_URID atom_sequence = map_uri(NULL, LV2_ATOM__Sequence), atom_chunk = map_uri(NULL, LV2_ATOM__Chunk);
    LV2_URID midi_event = map_uri(NULL, LV2_MIDI__MidiEvent);
    LilvInstance *inst = lilv_plugin_instantiate(p, rate, feats);
    if (!inst) return fail("the plugin would not instantiate", uri);
    float *controls = calloc(n, sizeof(float));
    memcpy(controls, values, n * sizeof(float));
    float *in[2] ={calloc(block, sizeof(float)), calloc(block, sizeof(float))};
    float **outs = calloc(n_out, sizeof(float *));
    uint8_t **atoms = calloc(n, sizeof(uint8_t *));
    for (uint32_t i = 0, ai = 0, ao = 0; i < n; ++i) {
        switch (kinds[i]) {
            case CONTROL_IN:
            case CONTROL_OUT:
                lilv_instance_connect_port(inst, i, &controls[i]);
                break;
            case AUDIO_IN: /* the first two take the block's left and right; an instrument's hear silence */
                lilv_instance_connect_port(inst, i, as_instrument ? calloc(block, sizeof(float)) : in[ai < 2 ? ai : 1]);
                ++ai;
                break;
            case AUDIO_OUT:
                outs[ao] = calloc(block, sizeof(float));
                lilv_instance_connect_port(inst, i, outs[ao++]);
                break;
            case ATOM_IN:
            case ATOM_OUT:
                atoms[i] = calloc(1, ATOM_CAPACITY);
                lilv_instance_connect_port(inst, i, atoms[i]);
                break;
            case CV_IN:
            case CV_OUT:
                lilv_instance_connect_port(inst, i, kinds[i] == CV_IN ? cv_input(i, n, block, values[i]) : cv_block(block, 0.0f));
                break;
            default:
                lilv_instance_connect_port(inst, i, NULL);
        }
    }
    PortCtx ctx = {world, p, controls, kinds, n, map_uri(NULL, LV2_ATOM__Float)};
    if (state_file && !restore_state(&ctx, inst, state_file)) return fail("the saved state would not load", state_file);
    Twin twin = {0};
    if (!as_instrument && n_in == 1 && n_out == 1) twin = twin_for(p, rate, feats, block, controls, kinds, n, in[1]);
    if (twin.inst && state_file) restore_state(&ctx, twin.inst, state_file);
    const bool summed = !as_instrument && n_in == 1 && !twin.inst; /* one input hears both channels, at half each */
    float *const right = twin.inst ? twin.out : outs[n_out > 1 ? 1 : 0];
    lilv_instance_activate(inst);
    if (twin.inst) lilv_instance_activate(twin.inst);
    const LV2_URID types[3] = {atom_sequence, atom_chunk, midi_event};
    int32_t latency = 0;
    if (lilv_plugin_has_latency(p)) {
        /* a plugin reports its latency on a control output once it has run */
        uint32_t li = lilv_plugin_get_latency_port_index(p);
        for (uint32_t i = 0; i < n; ++i)
            if (atoms[i]) {
                LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)atoms[i];
                seq->atom.type = kinds[i] == ATOM_IN ? atom_sequence : atom_chunk;
                seq->atom.size = kinds[i] == ATOM_IN ? sizeof(LV2_Atom_Sequence_Body) : ATOM_CAPACITY - sizeof(LV2_Atom);
                seq->body.unit = 0;
                seq->body.pad = 0;
            }
        worker_for(inst);
        lilv_instance_run(inst, fixed ? LIVE_FIXED : 64);
        worker_after_run();
        twin_run(&twin, atoms, kinds, n, fixed ? LIVE_FIXED : 64, types);
        if (li < n && controls[li] > 0) latency = (int32_t)llround(controls[li]);
    }
    if (fixed) latency += LIVE_FIXED;
    fwrite(&latency, 4, 1, stdout);
    fflush(stdout);
    uint8_t head[8], raw[8 * 1024];
    float *audio = calloc((size_t)block * 2, sizeof(float));
    static LiveEvent given[1024], pending[LIVE_PENDING], due[LIVE_PENDING];
    uint32_t held = 0;
    const size_t F = sizeof(float), room = (size_t)block + LIVE_FIXED;
    size_t have_in = 0, have_out = fixed ? LIVE_FIXED : 0;
    float *queue_in[2] = {calloc(room, F), calloc(room, F)};
    float *queue_out[2] = {calloc(room, F), calloc(room, F)};
    for (;;) {
        /* the editor turns while no message waits, and at least every 16 ms when blocks come back to back */
        if (live_ui_is_open() && live_ui_due() && !live_ui_turn()) {
            live_ui_close();
            fprintf(stderr, "formwav-editor-closed\n");
        }
        while (live_ui_is_open() && !input_waiting(5))
            if (!live_ui_turn()) {
                live_ui_close();
                fprintf(stderr, "formwav-editor-closed\n");
            }
        if (!read_all(head, 8)) break;
        uint32_t frames, count;
        memcpy(&frames, head, 4);
        memcpy(&count, head + 4, 4);
        if (count > 1024) count = 1024;
        if (!read_all(raw, (size_t)count * 8)) break;
        if (frames >= LIVE_CONTROL) {
            uint32_t code = frames - LIVE_CONTROL;
            if (code == 1 && live_ui_is_open()) answer(2, NULL, 0);
            else if (code == 1) {
                const char *why = live_ui_open(world, p, inst, &ctx, controls, kinds, n, atoms, rate);
                if (why) answer(-1, why, strlen(why));
                else answer(1, NULL, 0);
            } else if (code == 2) {
                live_ui_close();
                answer(0, NULL, 0);
            } else if (code == 3) answer(live_ui_is_open(), NULL, 0);
            else if (code == 4) {
                char *text = save_state(&ctx, inst);
                answer(0, text, text ? strlen(text) : 0);
                if (text) lilv_free(text);
            } else answer(-1, "not a control message this helper knows", 39);
            continue;
        }
        if (frames == 0) { /* the state as it is now (its text), or none */
            live_ui_close();
            char *text = save_state(&ctx, inst);
            uint32_t len = text ? (uint32_t)strlen(text) : 0;
            fwrite(&len, 4, 1, stdout);
            if (len) fwrite(text, 1, len, stdout);
            fflush(stdout);
            if (text) lilv_free(text);
            break;
        }
        if (frames > (uint32_t)block) return fail("a block longer than 4096 frames", NULL);
        if (!read_all(audio, (size_t)frames * 8)) break;
        for (uint32_t e = 0; e < count; ++e) {
            memcpy(&given[e].at, raw + 8 * e, 4);
            if (given[e].at >= frames) given[e].at = frames - 1;
            given[e].msg[0] = raw[8 * e + 4];
            given[e].msg[1] = (uint8_t)(raw[8 * e + 5] & 0x7F);
            given[e].msg[2] = (uint8_t)(raw[8 * e + 6] & 0x7F);
        }
        if (!fixed) {
            memcpy(in[0], audio, frames * F);
            memcpy(in[1], audio + frames, frames * F);
            for (uint32_t f = 0; summed && f < frames; ++f) in[0][f] = 0.5f * (in[0][f] + in[1][f]);
            live_run(inst, atoms, kinds, n, midi_port, given, count, frames, types);
            twin_run(&twin, atoms, kinds, n, frames, types);
            memcpy(audio, outs[0], frames * F);
            memcpy(audio + frames, right, frames * F);
        } else {
            /* a plugin that runs fixed blocks: what arrives is queued and run a whole block at a time, and the answer
               comes one block later (the latency said at the start) */
            for (uint32_t e = 0; e < count && held < LIVE_PENDING; ++e) {
                pending[held] = given[e];
                pending[held++].at += (uint32_t)have_in;
            }
            memcpy(queue_in[0] + have_in, audio, frames * F);
            memcpy(queue_in[1] + have_in, audio + frames, frames * F);
            have_in += frames;
            while (have_in >= LIVE_FIXED) {
                memcpy(in[0], queue_in[0], LIVE_FIXED * F);
                memcpy(in[1], queue_in[1], LIVE_FIXED * F);
                uint32_t now = 0, kept = 0;
                for (uint32_t e = 0; e < held; ++e) {
                    if (pending[e].at < LIVE_FIXED) {
                        due[now++] = pending[e];
                    } else {
                        pending[kept] = pending[e];
                        pending[kept++].at -= LIVE_FIXED;
                    }
                }
                held = kept;
                for (uint32_t f = 0; summed && f < LIVE_FIXED; ++f) in[0][f] = 0.5f * (in[0][f] + in[1][f]);
                live_run(inst, atoms, kinds, n, midi_port, due, now, LIVE_FIXED, types);
                twin_run(&twin, atoms, kinds, n, LIVE_FIXED, types);
                memcpy(queue_out[0] + have_out, outs[0], LIVE_FIXED * F);
                memcpy(queue_out[1] + have_out, right, LIVE_FIXED * F);
                have_out += LIVE_FIXED;
                have_in -= LIVE_FIXED;
                memmove(queue_in[0], queue_in[0] + LIVE_FIXED, have_in * F);
                memmove(queue_in[1], queue_in[1] + LIVE_FIXED, have_in * F);
            }
            memcpy(audio, queue_out[0], frames * F);
            memcpy(audio + frames, queue_out[1], frames * F);
            have_out -= frames;
            memmove(queue_out[0], queue_out[0] + frames, have_out * F);
            memmove(queue_out[1], queue_out[1] + frames, have_out * F);
        }
        if (fwrite(audio, sizeof(float), (size_t)frames * 2, stdout) != (size_t)frames * 2) break;
        fflush(stdout);
    }
    if (twin.inst) {
        lilv_instance_deactivate(twin.inst);
        lilv_instance_free(twin.inst);
    }
    lilv_instance_deactivate(inst);
    lilv_instance_free(inst);
    lilv_world_free(world);
    return 0;
}

#if defined(__linux__) || defined(__FreeBSD__)
/* v2.39.0: a plugin's own editor (an LV2 X11 UI, hosted directly as suil would host one of the host's own kind) in an
   X11 window, the plugin running beside it on silence so what the UI sends reaches it and what it reports reaches the
   UI; until the window is closed, a line `close` (or the end) on standard input, or the seconds pass; then its state is
   written as text. */
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <dlfcn.h>
#include <lv2/atom/util.h>
#include <lv2/data-access/data-access.h>
#include <lv2/instance-access/instance-access.h>
#include <lv2/log/log.h>
#include <lv2/parameters/parameters.h>
#include <lv2/ui/ui.h>
#include <poll.h>
#include <stdarg.h>
#include <time.h>
#include <unistd.h>

typedef struct {
    float *controls;
    const Kind *kinds;
    uint32_t n;
    uint8_t **atoms;
    LV2_URID event_transfer;
} UiCtx;

typedef struct {
    void (*run)(void *widget);
    void (*show)(void *widget);
    void (*hide)(void *widget);
} ExternalWidget;

typedef struct {
    void (*ui_closed)(LV2UI_Controller controller);
    const char *plugin_human_id;
} ExternalHost;

typedef struct {
    Display *dpy;
    Window top;
    int width, height, asked;
} Frame;

static int external_closed = 0;

static void external_ui_closed(LV2UI_Controller controller) {
    (void)controller;
    external_closed = 1;
}

static int frame_resize(LV2UI_Feature_Handle handle, int width, int height) {
    Frame *f = handle;
    if (width < 1 || height < 1) return 1;
    f->width = width;
    f->height = height;
    f->asked = 1;
    XResizeWindow(f->dpy, f->top, (unsigned)width, (unsigned)height);
    XFlush(f->dpy);
    return 0;
}

static uint32_t ui_port_index(LV2UI_Feature_Handle handle, const char *symbol) {
    PortCtx *c = handle;
    long i = port_of(c, symbol);
    return i < 0 ? LV2UI_INVALID_PORT_INDEX : (uint32_t)i;
}

static uint32_t ui_subscribe(LV2UI_Feature_Handle handle, uint32_t port, uint32_t protocol, const LV2_Feature *const *features) {
    (void)handle, (void)port, (void)protocol, (void)features;
    return 0;
}

static void ui_touch(LV2UI_Feature_Handle handle, uint32_t port, bool grabbed) {
    (void)handle, (void)port, (void)grabbed;
}

static int ui_vprintf(LV2_Log_Handle handle, LV2_URID type, const char *fmt, va_list ap) {
    (void)handle, (void)type;
    return vfprintf(stderr, fmt, ap);
}

static int ui_printf(LV2_Log_Handle handle, LV2_URID type, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int n = ui_vprintf(handle, type, fmt, ap);
    va_end(ap);
    return n;
}

/* The X window a UI handed back, as the child to size with the frame, or 0 when it is not a child of the frame. */
static Window child_of(Display *dpy, Window top, LV2UI_Widget widget) {
    Window root, parent, *kids = NULL;
    unsigned int count = 0;
    Window found = 0;
    if (XQueryTree(dpy, top, &root, &parent, &kids, &count)) {
        for (unsigned int i = 0; i < count; ++i)
            if (kids[i] == (Window)(uintptr_t)widget) found = kids[i];
        if (!found && count == 1) found = kids[0];
    }
    if (kids) XFree(kids);
    return found;
}

static void size_hints(Display *dpy, Window top, int width, int height, int fixed) {
    XSizeHints *hints = XAllocSizeHints();
    if (!hints) return;
    hints->flags = PSize | PMinSize | (fixed ? PMaxSize : 0);
    hints->width = hints->min_width = hints->max_width = width;
    hints->height = hints->min_height = hints->max_height = height;
    if (!fixed) hints->min_width = hints->min_height = 64;
    XSetWMNormalHints(dpy, top, hints);
    XFree(hints);
}

static void ui_write(LV2UI_Controller controller, uint32_t port, uint32_t size, uint32_t protocol, const void *buffer) {
    UiCtx *c = controller;
    if (port >= c->n) return;
    if (protocol == 0 && is_input(c->kinds[port]) && size == sizeof(float)) {
        c->controls[port] = *(const float *)buffer;
        if (c->kinds[port] == CV_IN) cv_set(port, c->controls[port]);
    } else if (protocol == c->event_transfer && c->kinds[port] == ATOM_IN && c->atoms[port]) {
        /* an atom for the plugin's input, at the start of the next run */
        LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)c->atoms[port];
        const LV2_Atom *atom = buffer;
        uint32_t need = (uint32_t)sizeof(LV2_Atom_Event) + lv2_atom_pad_size(atom->size);
        if (sizeof(LV2_Atom) + seq->atom.size + need > ATOM_CAPACITY) return;
        LV2_Atom_Event *ev = (LV2_Atom_Event *)((uint8_t *)LV2_ATOM_BODY(&seq->atom) + seq->atom.size);
        ev->time.frames = 0;
        memcpy(&ev->body, atom, sizeof(LV2_Atom) + atom->size);
        seq->atom.size += need;
    }
}

static double now_s(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (double)t.tv_sec + (double)t.tv_nsec / 1e9;
}

static int edit(int argc, char **argv) {
    const char *uri = argv[2], *state_in = argv[3], *state_out = argv[4];
    double seconds = argc > 5 ? atof(argv[5]) : 3600.0;
    const int block = 512, rate = 48000;
    LilvWorld *world = lilv_world_new();
    lilv_world_load_all(world);
    Uris u = uris_for(world);
    LilvNode *uri_node = lilv_new_uri(world, uri);
    const LilvPlugin *p = lilv_plugins_get_by_uri(lilv_world_get_all_plugins(world), uri_node);
    lilv_node_free(uri_node);
    if (!p) return fail("no LV2 plugin", uri);
    char why[512];
    const char *refused = refusal(p, &u, why, sizeof why);
    if (refused) return fail("cannot host this plugin:", refused);
    /* its X11 UI */
    LilvNode *x11 = lilv_new_uri(world, LV2_UI__X11UI);
    LilvNode *kxui = lilv_new_uri(world, KX_EXTERNAL_UI_WIDGET);
    LilvNode *extui = lilv_new_uri(world, LV2_EXTERNAL_UI_WIDGET);
    const LilvUI *ui = NULL;
    int external = 0;
    LilvUIs *uis = lilv_plugin_get_uis(p);
    LILV_FOREACH (uis, i, uis) {
        const LilvUI *candidate = lilv_uis_get(uis, i);
        if (lilv_ui_is_a(candidate, x11)) {
            ui = candidate;
            external = 0;
            break;
        }
        if (!ui && (lilv_ui_is_a(candidate, kxui) || lilv_ui_is_a(candidate, extui))) {
            ui = candidate;
            external = 1;
        }
    }
    lilv_node_free(kxui);
    lilv_node_free(extui);
    if (!ui) return fail("the plugin has no editor of its own that opens here", uri);
    uint32_t n = lilv_plugin_get_num_ports(p);
    Kind *kinds = calloc(n, sizeof(Kind));
    float *controls = calloc(n, sizeof(float));
    float *last = calloc(n, sizeof(float));
    lilv_plugin_get_port_ranges_float(p, NULL, NULL, controls);
    for (uint32_t i = 0; i < n; ++i) {
        kinds[i] = kind_of(p, lilv_plugin_get_port_by_index(p, i), &u);
        if (isnan(controls[i])) controls[i] = 0.0f;
    }
    const LV2_Feature *const *feats = blocks_for(wants_fixed(world, p), block);
    LV2_URID atom_sequence = map_uri(NULL, LV2_ATOM__Sequence), atom_chunk = map_uri(NULL, LV2_ATOM__Chunk);
    LilvInstance *inst = lilv_plugin_instantiate(p, rate, feats);
    if (!inst) return fail("the plugin would not instantiate", uri);
    uint8_t **atoms = calloc(n, sizeof(uint8_t *));
    for (uint32_t i = 0; i < n; ++i) {
        switch (kinds[i]) {
            case CONTROL_IN:
            case CONTROL_OUT:
                lilv_instance_connect_port(inst, i, &controls[i]);
                break;
            case AUDIO_IN:
            case AUDIO_OUT:
                lilv_instance_connect_port(inst, i, calloc(block, sizeof(float)));
                break;
            case CV_IN:
            case CV_OUT:
                lilv_instance_connect_port(inst, i, kinds[i] == CV_IN ? cv_input(i, n, block, controls[i]) : cv_block(block, 0.0f));
                break;
            case ATOM_IN:
            case ATOM_OUT:
                atoms[i] = calloc(1, ATOM_CAPACITY);
                lilv_instance_connect_port(inst, i, atoms[i]);
                break;
            default:
                lilv_instance_connect_port(inst, i, NULL);
        }
    }
    PortCtx ctx = {world, p, controls, kinds, n, map_uri(NULL, LV2_ATOM__Float)};
    if (strcmp(state_in, "-") && !restore_state(&ctx, inst, state_in)) return fail("the saved state would not load", state_in);
    lilv_instance_activate(inst);
    for (uint32_t i = 0; i < n; ++i)
        if (atoms[i] && kinds[i] == ATOM_IN) {
            LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)atoms[i];
            seq->atom.type = atom_sequence;
            seq->atom.size = sizeof(LV2_Atom_Sequence_Body);
            seq->body.unit = 0;
            seq->body.pad = 0;
        }
    /* the window, mapped once the editor has said its size */
    Display *dpy = XOpenDisplay(NULL);
    if (!dpy) return fail("no X display", NULL);
    Window win = XCreateSimpleWindow(dpy, DefaultRootWindow(dpy), 40, 40, 400, 300, 0, 0, BlackPixel(dpy, DefaultScreen(dpy)));
    char title[300];
    LilvNode *name = lilv_plugin_get_name(p);
    snprintf(title, sizeof title, "%s (formwav)", name ? lilv_node_as_string(name) : uri);
    if (name) lilv_node_free(name);
    XStoreName(dpy, win, title);
    Atom delete_window = XInternAtom(dpy, "WM_DELETE_WINDOW", False);
    XSetWMProtocols(dpy, win, &delete_window, 1);
    XSelectInput(dpy, win, StructureNotifyMask);
    Frame frame = {dpy, win, 400, 300, 0};
    LilvNode *no_user_resize = lilv_new_uri(world, LV2_UI__noUserResize);
    LilvNode *optional = lilv_new_uri(world, LV2_CORE__optionalFeature);
    LilvNode *required = lilv_new_uri(world, LV2_CORE__requiredFeature);
    int fixed = lilv_world_ask(world, lilv_ui_get_uri(ui), optional, no_user_resize) || lilv_world_ask(world, lilv_ui_get_uri(ui), required, no_user_resize);
    lilv_node_free(no_user_resize);
    lilv_node_free(optional);
    lilv_node_free(required);
    /* the UI's library, its descriptor and its instance */
    char *binary = lilv_file_uri_parse(lilv_node_as_uri(lilv_ui_get_binary_uri(ui)), NULL);
    char *bundle = lilv_file_uri_parse(lilv_node_as_uri(lilv_ui_get_bundle_uri(ui)), NULL);
    void *lib = dlopen(binary, RTLD_NOW | RTLD_LOCAL);
    if (!lib) return fail("the editor's library would not load:", dlerror());
    LV2UI_DescriptorFunction get = (LV2UI_DescriptorFunction)dlsym(lib, "lv2ui_descriptor");
    const LV2UI_Descriptor *desc = NULL;
    for (uint32_t i = 0; get && (desc = get(i)); ++i)
        if (!strcmp(desc->URI, lilv_node_as_uri(lilv_ui_get_uri(ui)))) break;
    if (!desc) return fail("the editor's library has no such editor", binary);
    UiCtx uictx = {controls, kinds, n, atoms, map_uri(NULL, LV2_ATOM__eventTransfer)};
    /* what editors made with the common toolkits ask for: a size they can set, an idle call, the plugin's own data,
       ports by symbol, a log, and the rate; without ui:resize some dereference a null and crash */
    float ui_rate = (float)rate, update_rate = 60.0f;
    LV2_URID atom_float = map_uri(NULL, LV2_ATOM__Float);
    LV2_Options_Option ui_options[] = {
        options[0],
        options[1],
        {LV2_OPTIONS_INSTANCE, 0, map_uri(NULL, LV2_PARAMETERS__sampleRate), sizeof(float), atom_float, &ui_rate},
        {LV2_OPTIONS_INSTANCE, 0, map_uri(NULL, LV2_UI__updateRate), sizeof(float), atom_float, &update_rate},
        {LV2_OPTIONS_INSTANCE, 0, 0, 0, 0, NULL},
    };
    LV2UI_Resize resize = {&frame, frame_resize};
    LV2UI_Port_Map port_map = {&ctx, ui_port_index};
    LV2UI_Port_Subscribe subscribe = {&ctx, ui_subscribe, ui_subscribe};
    LV2UI_Touch touch = {&ctx, ui_touch};
    LV2_Log_Log log = {NULL, ui_printf, ui_vprintf};
    const LV2_Descriptor *plugin_desc = lilv_instance_get_descriptor(inst);
    LV2_Extension_Data_Feature data_access = {plugin_desc ? plugin_desc->extension_data : NULL};
    ExternalHost kx_host = {external_ui_closed, title};
    LV2_Feature f_ui_options = {LV2_OPTIONS__options, ui_options};
    LV2_Feature f_parent = {LV2_UI__parent, (void *)(uintptr_t)win};
    LV2_Feature f_instance = {LV2_INSTANCE_ACCESS_URI, lilv_instance_get_handle(inst)};
    LV2_Feature f_data = {LV2_DATA_ACCESS_URI, &data_access};
    LV2_Feature f_resize = {LV2_UI__resize, &resize};
    LV2_Feature f_idle = {LV2_UI__idleInterface, NULL};
    LV2_Feature f_port_map = {LV2_UI__portMap, &port_map};
    LV2_Feature f_subscribe = {LV2_UI__portSubscribe, &subscribe};
    LV2_Feature f_touch = {LV2_UI__touch, &touch};
    LV2_Feature f_log = {LV2_LOG__log, &log};
    LV2_Feature f_kx_host = {KX_EXTERNAL_UI_HOST, &kx_host};
    LV2_Feature f_ext_host = {LV2_EXTERNAL_UI_HOST, &kx_host};
    const LV2_Feature *ui_features[] = {&f_map, &f_unmap, &f_ui_options, &f_instance, &f_data, &f_idle, &f_port_map, &f_subscribe, &f_touch, &f_log, external ? &f_kx_host : &f_parent, external ? &f_ext_host : &f_resize, NULL};
    LV2UI_Widget widget = NULL;
    external_closed = 0;
    LV2UI_Handle handle = desc->instantiate(desc, lilv_node_as_uri(lilv_plugin_get_uri(p)), bundle, ui_write, &uictx, &widget, ui_features);
    if (!handle) return fail("the editor would not open", binary);
    const LV2UI_Idle_Interface *idle = desc->extension_data ? desc->extension_data(LV2_UI__idleInterface) : NULL;
    const LV2UI_Show_Interface *show = desc->extension_data ? desc->extension_data(LV2_UI__showInterface) : NULL;
    const LV2UI_Resize *ui_resize = desc->extension_data ? desc->extension_data(LV2_UI__resize) : NULL;
    ExternalWidget *ext = external ? (ExternalWidget *)widget : NULL;
    if (external && !ext) return fail("the editor gave no window to show", binary);
    Window child = 0;
    if (!external) {
        /* the frame takes the editor's own size when it did not ask for one */
        child = child_of(dpy, win, widget);
        if (!frame.asked && child) {
            XWindowAttributes at;
            if (XGetWindowAttributes(dpy, child, &at) && at.width > 1 && at.height > 1) {
                frame.width = at.width;
                frame.height = at.height;
                XResizeWindow(dpy, win, (unsigned)at.width, (unsigned)at.height);
            }
        }
        size_hints(dpy, win, frame.width, frame.height, fixed);
        XMapWindow(dpy, win);
        XFlush(dpy);
        if (show && show->show) show->show(handle);
    } else if (ext->show) {
        ext->show(ext);
    }
    fprintf(stderr, "fwlv2: %s editor %dx%d\n", external ? "external" : "embedded", frame.width, frame.height);
    /* the UI shown the values as they are */
    if (desc->port_event)
        for (uint32_t i = 0; i < n; ++i)
            if (kinds[i] == CONTROL_IN || kinds[i] == CONTROL_OUT) desc->port_event(handle, i, sizeof(float), 0, &controls[i]);
    memcpy(last, controls, n * sizeof(float));
    const char *ended = "time";
    double deadline = now_s() + (seconds < 1 ? 1 : seconds);
    char line[256];
    size_t have = 0;
    while (now_s() < deadline) {
        struct pollfd pin = {0, POLLIN, 0};
        if (poll(&pin, 1, 0) > 0) {
            ssize_t got = read(0, line + have, sizeof line - 1 - have);
            if (got <= 0) {
                ended = "input closed";
                break;
            }
            have += (size_t)got;
            line[have] = 0;
            if (strstr(line, "close")) {
                ended = "closed from the app";
                break;
            }
            if (have > 200) have = 0;
        }
        int closed = 0;
        while (XPending(dpy)) {
            XEvent ev;
            XNextEvent(dpy, &ev);
            if ((ev.type == ClientMessage && (Atom)ev.xclient.data.l[0] == delete_window) || (ev.type == DestroyNotify && ev.xdestroywindow.window == win)) closed = 1;
            /* the person resized the frame: the editor follows, through its own resize call when it has one */
            if (ev.type == ConfigureNotify && ev.xconfigure.window == win && !fixed && (ev.xconfigure.width != frame.width || ev.xconfigure.height != frame.height)) {
                frame.width = ev.xconfigure.width;
                frame.height = ev.xconfigure.height;
                if (child) XResizeWindow(dpy, child, (unsigned)frame.width, (unsigned)frame.height);
                if (ui_resize && ui_resize->ui_resize) ui_resize->ui_resize(handle, frame.width, frame.height);
            }
        }
        if (ext && ext->run) ext->run(ext);
        if (external_closed) closed = 1;
        if (closed) {
            ended = "window closed";
            break;
        }
        for (uint32_t i = 0; i < n; ++i)
            if (atoms[i] && kinds[i] == ATOM_OUT) {
                LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)atoms[i];
                seq->atom.type = atom_chunk;
                seq->atom.size = ATOM_CAPACITY - sizeof(LV2_Atom);
            }
        worker_for(inst);
        lilv_instance_run(inst, block);
        worker_after_run();
        for (uint32_t i = 0; i < n; ++i) {
            if (atoms[i] && kinds[i] == ATOM_IN) { /* sent; empty for the next run */
                LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)atoms[i];
                seq->atom.type = atom_sequence;
                seq->atom.size = sizeof(LV2_Atom_Sequence_Body);
            }
            if (!desc->port_event) continue;
            if (kinds[i] == CONTROL_OUT && controls[i] != last[i]) desc->port_event(handle, i, sizeof(float), 0, &controls[i]);
            if (atoms[i] && kinds[i] == ATOM_OUT) {
                LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)atoms[i];
                LV2_ATOM_SEQUENCE_FOREACH (seq, ev) desc->port_event(handle, i, sizeof(LV2_Atom) + ev->body.size, uictx.event_transfer, &ev->body);
            }
            last[i] = controls[i];
        }
        if (idle && idle->idle && idle->idle(handle)) {
            ended = "window closed";
            break;
        }
        usleep(10000);
    }
    if (ext && ext->hide && !external_closed) ext->hide(ext);
    desc->cleanup(handle);
    XDestroyWindow(dpy, win);
    XCloseDisplay(dpy);
    char *text = save_state(&ctx, inst);
    lilv_instance_deactivate(inst);
    FILE *out = fopen(state_out, "wb");
    if (!out) return fail("cannot write", state_out);
    size_t len = text ? strlen(text) : 0;
    if (len) fwrite(text, 1, len, out);
    fclose(out);
    if (text) lilv_free(text);
    printf("{\"format\": \"lv2\", \"ended\": \"%s\", \"state_bytes\": %zu}\n", ended, len);
    lilv_instance_free(inst);
    lilv_free(binary);
    lilv_free(bundle);
    lilv_node_free(x11);
    lilv_world_free(world);
    return 0;
}
#else
static int edit(int argc, char **argv) {
    (void)argc;
    return fail("an LV2 plugin's own editor opens on Linux here, not for", argv[2]);
}
#endif

#if defined(__linux__) || defined(__FreeBSD__)
/* v2.48.0, issue #59: the editor of the live instance, made as edit() makes its own; every feature it is given is
   kept here for the editor's life. The UI's events for an atom input wait in `pending` until the next run, as
   live_run empties the inputs; after each run the changed control outputs and the atom outputs go to the UI, so its
   meters show the signal the engine sends. */
typedef struct {
    Display *dpy;
    Window win, child;
    Atom del;
    Frame frame;
    int fixed, external;
    void *lib;
    char *binary, *bundle;
    const LV2UI_Descriptor *desc;
    LV2UI_Handle handle;
    const LV2UI_Idle_Interface *idle;
    const LV2UI_Resize *ui_resize;
    ExternalWidget *ext;
    UiCtx uictx;
    uint8_t **pending, **atoms;
    LV2_URID seq_type;
    float *last;
    char title[300];
    float rate, update_rate;
    LV2_Options_Option options[5];
    LV2UI_Resize resize;
    LV2UI_Port_Map port_map;
    LV2UI_Port_Subscribe subscribe;
    LV2UI_Touch touch;
    LV2_Log_Log log;
    LV2_Extension_Data_Feature data_access;
    ExternalHost kx_host;
    LV2_Feature f_options, f_parent, f_instance, f_data, f_resize, f_idle, f_port_map, f_subscribe, f_touch, f_log, f_kx_host, f_ext_host;
    const LV2_Feature *features[16];
} LiveUi;

static LiveUi *live_ui = NULL;

static int live_ui_is_open(void) {
    return live_ui != NULL;
}

static int input_waiting(int ms) {
    struct pollfd pin = {0, POLLIN, 0};
    return poll(&pin, 1, ms) > 0;
}

static const char *live_ui_open(LilvWorld *world, const LilvPlugin *p, LilvInstance *inst, PortCtx *ctx, float *controls, const Kind *kinds, uint32_t n, uint8_t **atoms, int rate) {
    LilvNode *x11 = lilv_new_uri(world, LV2_UI__X11UI);
    LilvNode *kxui = lilv_new_uri(world, KX_EXTERNAL_UI_WIDGET);
    LilvNode *extui = lilv_new_uri(world, LV2_EXTERNAL_UI_WIDGET);
    const LilvUI *ui = NULL;
    int external = 0;
    LilvUIs *uis = lilv_plugin_get_uis(p);
    LILV_FOREACH (uis, i, uis) {
        const LilvUI *candidate = lilv_uis_get(uis, i);
        if (lilv_ui_is_a(candidate, x11)) {
            ui = candidate;
            external = 0;
            break;
        }
        if (!ui && (lilv_ui_is_a(candidate, kxui) || lilv_ui_is_a(candidate, extui))) {
            ui = candidate;
            external = 1;
        }
    }
    lilv_node_free(x11);
    lilv_node_free(kxui);
    lilv_node_free(extui);
    if (!ui) return "the plugin has no editor of its own that opens here";
    Display *dpy = XOpenDisplay(NULL);
    if (!dpy) return "no X display";
    LiveUi *u = calloc(1, sizeof(LiveUi));
    u->dpy = dpy;
    u->external = external;
    u->win = XCreateSimpleWindow(dpy, DefaultRootWindow(dpy), 40, 40, 400, 300, 0, 0, BlackPixel(dpy, DefaultScreen(dpy)));
    LilvNode *name = lilv_plugin_get_name(p);
    snprintf(u->title, sizeof u->title, "%s (formwav)", name ? lilv_node_as_string(name) : lilv_node_as_uri(lilv_plugin_get_uri(p)));
    if (name) lilv_node_free(name);
    XStoreName(dpy, u->win, u->title);
    u->del = XInternAtom(dpy, "WM_DELETE_WINDOW", False);
    XSetWMProtocols(dpy, u->win, &u->del, 1);
    XSelectInput(dpy, u->win, StructureNotifyMask);
    u->frame = (Frame){dpy, u->win, 400, 300, 0};
    LilvNode *no_user_resize = lilv_new_uri(world, LV2_UI__noUserResize);
    LilvNode *optional = lilv_new_uri(world, LV2_CORE__optionalFeature);
    LilvNode *required = lilv_new_uri(world, LV2_CORE__requiredFeature);
    u->fixed = lilv_world_ask(world, lilv_ui_get_uri(ui), optional, no_user_resize) || lilv_world_ask(world, lilv_ui_get_uri(ui), required, no_user_resize);
    lilv_node_free(no_user_resize);
    lilv_node_free(optional);
    lilv_node_free(required);
    u->binary = lilv_file_uri_parse(lilv_node_as_uri(lilv_ui_get_binary_uri(ui)), NULL);
    u->bundle = lilv_file_uri_parse(lilv_node_as_uri(lilv_ui_get_bundle_uri(ui)), NULL);
    if (qt_offscreen_ours) {
        unsetenv("QT_QPA_PLATFORM");
        qt_offscreen_ours = 0;
    }
    /* kept loaded after its editor closes: a UI library on GTK or Qt cannot be unloaded and loaded again in one process */
    u->lib = dlopen(u->binary, RTLD_NOW | RTLD_LOCAL | RTLD_NODELETE);
    const char *why = NULL;
    if (!u->lib) why = "the editor's library would not load";
    LV2UI_DescriptorFunction get = u->lib ? (LV2UI_DescriptorFunction)dlsym(u->lib, "lv2ui_descriptor") : NULL;
    for (uint32_t i = 0; get && (u->desc = get(i)); ++i)
        if (!strcmp(u->desc->URI, lilv_node_as_uri(lilv_ui_get_uri(ui)))) break;
    if (!why && !u->desc) why = "the editor's library has no such editor";
    if (why) {
        if (u->lib) dlclose(u->lib);
        XDestroyWindow(dpy, u->win);
        XCloseDisplay(dpy);
        lilv_free(u->binary);
        lilv_free(u->bundle);
        free(u);
        return why;
    }
    u->pending = calloc(n, sizeof(uint8_t *));
    for (uint32_t i = 0; i < n; ++i)
        if (kinds[i] == ATOM_IN && atoms[i]) {
            u->pending[i] = calloc(1, ATOM_CAPACITY);
            LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)u->pending[i];
            seq->atom.type = map_uri(NULL, LV2_ATOM__Sequence);
            seq->atom.size = sizeof(LV2_Atom_Sequence_Body);
        }
    u->uictx = (UiCtx){controls, kinds, n, u->pending, map_uri(NULL, LV2_ATOM__eventTransfer)};
    u->atoms = atoms;
    u->last = calloc(n, sizeof(float));
    u->seq_type = map_uri(NULL, LV2_ATOM__Sequence);
    u->rate = (float)rate;
    u->update_rate = 60.0f;
    LV2_URID atom_float = map_uri(NULL, LV2_ATOM__Float);
    u->options[0] = options[0];
    u->options[1] = options[1];
    u->options[2] = (LV2_Options_Option){LV2_OPTIONS_INSTANCE, 0, map_uri(NULL, LV2_PARAMETERS__sampleRate), sizeof(float), atom_float, &u->rate};
    u->options[3] = (LV2_Options_Option){LV2_OPTIONS_INSTANCE, 0, map_uri(NULL, LV2_UI__updateRate), sizeof(float), atom_float, &u->update_rate};
    u->options[4] = (LV2_Options_Option){LV2_OPTIONS_INSTANCE, 0, 0, 0, 0, NULL};
    u->resize = (LV2UI_Resize){&u->frame, frame_resize};
    u->port_map = (LV2UI_Port_Map){ctx, ui_port_index};
    u->subscribe = (LV2UI_Port_Subscribe){ctx, ui_subscribe, ui_subscribe};
    u->touch = (LV2UI_Touch){ctx, ui_touch};
    u->log = (LV2_Log_Log){NULL, ui_printf, ui_vprintf};
    const LV2_Descriptor *plugin_desc = lilv_instance_get_descriptor(inst);
    u->data_access = (LV2_Extension_Data_Feature){plugin_desc ? plugin_desc->extension_data : NULL};
    u->kx_host = (ExternalHost){external_ui_closed, u->title};
    u->f_options = (LV2_Feature){LV2_OPTIONS__options, u->options};
    u->f_parent = (LV2_Feature){LV2_UI__parent, (void *)(uintptr_t)u->win};
    u->f_instance = (LV2_Feature){LV2_INSTANCE_ACCESS_URI, lilv_instance_get_handle(inst)};
    u->f_data = (LV2_Feature){LV2_DATA_ACCESS_URI, &u->data_access};
    u->f_resize = (LV2_Feature){LV2_UI__resize, &u->resize};
    u->f_idle = (LV2_Feature){LV2_UI__idleInterface, NULL};
    u->f_port_map = (LV2_Feature){LV2_UI__portMap, &u->port_map};
    u->f_subscribe = (LV2_Feature){LV2_UI__portSubscribe, &u->subscribe};
    u->f_touch = (LV2_Feature){LV2_UI__touch, &u->touch};
    u->f_log = (LV2_Feature){LV2_LOG__log, &u->log};
    u->f_kx_host = (LV2_Feature){KX_EXTERNAL_UI_HOST, &u->kx_host};
    u->f_ext_host = (LV2_Feature){LV2_EXTERNAL_UI_HOST, &u->kx_host};
    const LV2_Feature *list[] = {&f_map, &f_unmap, &u->f_options, &u->f_instance, &u->f_data, &u->f_idle, &u->f_port_map, &u->f_subscribe, &u->f_touch, &u->f_log, external ? &u->f_kx_host : &u->f_parent, external ? &u->f_ext_host : &u->f_resize, NULL};
    memcpy(u->features, list, sizeof list);
    LV2UI_Widget widget = NULL;
    external_closed = 0;
    u->handle = u->desc->instantiate(u->desc, lilv_node_as_uri(lilv_plugin_get_uri(p)), u->bundle, ui_write, &u->uictx, &widget, u->features);
    if (!u->handle) {
        live_ui = u;
        live_ui_close();
        return "the editor would not open";
    }
    u->idle = u->desc->extension_data ? u->desc->extension_data(LV2_UI__idleInterface) : NULL;
    const LV2UI_Show_Interface *show = u->desc->extension_data ? u->desc->extension_data(LV2_UI__showInterface) : NULL;
    u->ui_resize = u->desc->extension_data ? u->desc->extension_data(LV2_UI__resize) : NULL;
    u->ext = external ? (ExternalWidget *)widget : NULL;
    if (!external) {
        u->child = child_of(dpy, u->win, widget);
        if (!u->frame.asked && u->child) {
            XWindowAttributes at;
            if (XGetWindowAttributes(dpy, u->child, &at) && at.width > 1 && at.height > 1) {
                u->frame.width = at.width;
                u->frame.height = at.height;
                XResizeWindow(dpy, u->win, (unsigned)at.width, (unsigned)at.height);
            }
        }
        size_hints(dpy, u->win, u->frame.width, u->frame.height, u->fixed);
        XMapWindow(dpy, u->win);
        XFlush(dpy);
        if (show && show->show) show->show(u->handle);
    } else if (u->ext && u->ext->show) {
        u->ext->show(u->ext);
    }
    if (u->desc->port_event)
        for (uint32_t i = 0; i < n; ++i)
            if (kinds[i] == CONTROL_IN || kinds[i] == CONTROL_OUT) u->desc->port_event(u->handle, i, sizeof(float), 0, &controls[i]);
    memcpy(u->last, controls, n * sizeof(float));
    fprintf(stderr, "fwlv2 live: %s editor %dx%d\n", external ? "external" : "embedded", u->frame.width, u->frame.height);
    live_ui = u;
    return NULL;
}

static double live_ui_turned = 0;

static int live_ui_due(void) {
    return now_s() - live_ui_turned >= 0.016;
}

static int live_ui_turn(void) {
    LiveUi *u = live_ui;
    if (!u) return 0;
    live_ui_turned = now_s();
    int closed = 0;
    while (XPending(u->dpy)) {
        XEvent ev;
        XNextEvent(u->dpy, &ev);
        if ((ev.type == ClientMessage && (Atom)ev.xclient.data.l[0] == u->del) || (ev.type == DestroyNotify && ev.xdestroywindow.window == u->win)) closed = 1;
        if (ev.type == ConfigureNotify && ev.xconfigure.window == u->win && !u->fixed && (ev.xconfigure.width != u->frame.width || ev.xconfigure.height != u->frame.height)) {
            u->frame.width = ev.xconfigure.width;
            u->frame.height = ev.xconfigure.height;
            if (u->child) XResizeWindow(u->dpy, u->child, (unsigned)u->frame.width, (unsigned)u->frame.height);
            if (u->ui_resize && u->ui_resize->ui_resize) u->ui_resize->ui_resize(u->handle, u->frame.width, u->frame.height);
        }
    }
    if (u->ext && u->ext->run) u->ext->run(u->ext);
    if (external_closed) closed = 1;
    if (u->idle && u->idle->idle && u->idle->idle(u->handle)) closed = 1;
    return !closed;
}

static void live_ui_close(void) {
    LiveUi *u = live_ui;
    if (!u) return;
    live_ui = NULL;
    if (u->handle) {
        if (u->ext && u->ext->hide && !external_closed) u->ext->hide(u->ext);
        u->desc->cleanup(u->handle);
    }
    if (u->lib) dlclose(u->lib);
    XDestroyWindow(u->dpy, u->win);
    XCloseDisplay(u->dpy);
    for (uint32_t i = 0; i < u->uictx.n; ++i) free(u->pending[i]);
    free(u->pending);
    free(u->last);
    lilv_free(u->binary);
    lilv_free(u->bundle);
    free(u);
}

static void live_ui_before(uint8_t **atoms) {
    LiveUi *u = live_ui;
    if (!u) return;
    for (uint32_t i = 0; i < u->uictx.n; ++i) {
        if (!u->pending[i] || !atoms[i]) continue;
        LV2_Atom_Sequence *from = (LV2_Atom_Sequence *)u->pending[i], *to = (LV2_Atom_Sequence *)atoms[i];
        uint32_t body = from->atom.size - (uint32_t)sizeof(LV2_Atom_Sequence_Body);
        if (body && sizeof(LV2_Atom) + to->atom.size + body <= ATOM_CAPACITY) {
            memcpy((uint8_t *)LV2_ATOM_BODY(&to->atom) + to->atom.size, (uint8_t *)LV2_ATOM_BODY(&from->atom) + sizeof(LV2_Atom_Sequence_Body), body);
            to->atom.size += body;
        }
        from->atom.size = sizeof(LV2_Atom_Sequence_Body);
    }
}

static void live_ui_after(void) {
    LiveUi *u = live_ui;
    if (!u || !u->desc->port_event) return;
    for (uint32_t i = 0; i < u->uictx.n; ++i) {
        const Kind k = u->uictx.kinds[i];
        if (k == CONTROL_OUT && u->uictx.controls[i] != u->last[i]) u->desc->port_event(u->handle, i, sizeof(float), 0, &u->uictx.controls[i]);
        /* only a sequence the plugin wrote: an output it left as the empty chunk it was given holds no events */
        if (k == ATOM_OUT && u->atoms[i] && ((LV2_Atom_Sequence *)u->atoms[i])->atom.type == u->seq_type) {
            LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)u->atoms[i];
            LV2_ATOM_SEQUENCE_FOREACH (seq, ev) u->desc->port_event(u->handle, i, sizeof(LV2_Atom) + ev->body.size, u->uictx.event_transfer, &ev->body);
        }
        u->last[i] = u->uictx.controls[i];
    }
}
#else
static int live_ui_is_open(void) {
    return 0;
}
static int input_waiting(int ms) {
    (void)ms;
    return 1;
}
static const char *live_ui_open(LilvWorld *world, const LilvPlugin *p, LilvInstance *inst, PortCtx *ctx, float *controls, const Kind *kinds, uint32_t n, uint8_t **atoms, int rate) {
    (void)world, (void)p, (void)inst, (void)ctx, (void)controls, (void)kinds, (void)n, (void)atoms, (void)rate;
    return "an LV2 plugin's own editor opens on Linux here";
}
static int live_ui_turn(void) {
    return 0;
}
static int live_ui_due(void) {
    return 0;
}
static void live_ui_close(void) {}
static void live_ui_before(uint8_t **atoms) {
    (void)atoms;
}
static void live_ui_after(void) {}
#endif

int main(int argc, char **argv) {
    if (argc >= 5 && !strcmp(argv[1], "live")) return live(argc, argv);
    if (argc >= 5 && !strcmp(argv[1], "edit")) return edit(argc, argv);
    if (argc >= 2 && !strcmp(argv[1], "list")) return list();
    if (argc >= 5 && !strcmp(argv[1], "run")) return run(argc, argv);
    if (argc >= 5 && !strcmp(argv[1], "instrument")) return instrument(argc, argv);
    fprintf(stderr, "usage: fwlv2 list | fwlv2 run <uri> <in.wav> <out.wav> [--block N] [--tail S] [port=value ...] | fwlv2 instrument <uri> <notes.txt> <out.wav> [rate] [seconds] [port=value ...] | fwlv2 live <effect|instrument> <uri> <rate> [@state] [port=value ...] | fwlv2 edit <uri> <state-in|-> <state-out> [seconds]\n");
    return 2;
}
