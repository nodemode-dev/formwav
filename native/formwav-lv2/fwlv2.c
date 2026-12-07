/*
 * fwlv2: formwav's LV2 plugin host (AU-27).
 *
 * Follows lilv's lv2apply (Copyright 2007-2019 David Robillard, ISC licence) in what the two share: each port's value
 * starts at its default (from its range, NaN taken as 0), control values are set by symbol (or here also by index),
 * a mono file is spread round-robin over the plugin's inputs, and with --block 1 the plugin runs a frame at a time as
 * lv2apply's does. Altered and extended for formwav: blocks of frames (1024 by default), a mono plugin run once per
 * channel of a wider file, a tail of silence after the file (for reverbs and delays), atom ports given empty
 * sequences, the URID map, options and bounded block length many plugins require (lv2apply gives none), a worker run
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
static int32_t min_block = 1, max_block = 1024;
static LV2_Options_Option options[3];
static LV2_Feature f_map = {LV2_URID__map, &urid_map};
static LV2_Feature f_unmap = {LV2_URID__unmap, &urid_unmap};
static LV2_Feature f_options = {LV2_OPTIONS__options, options};
static LV2_Feature f_bounded = {LV2_BUF_SIZE__boundedBlockLength, NULL};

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
static const char *provided[] = {LV2_URID__map, LV2_URID__unmap, LV2_OPTIONS__options, LV2_BUF_SIZE__boundedBlockLength, LV2_WORKER__schedule, NULL};

static void set_options(void) {
    LV2_URID atom_int = map_uri(NULL, LV2_ATOM__Int);
    options[0] = (LV2_Options_Option){LV2_OPTIONS_INSTANCE, 0, map_uri(NULL, LV2_BUF_SIZE__minBlockLength), sizeof(int32_t), atom_int, &min_block};
    options[1] = (LV2_Options_Option){LV2_OPTIONS_INSTANCE, 0, map_uri(NULL, LV2_BUF_SIZE__maxBlockLength), sizeof(int32_t), atom_int, &max_block};
    options[2] = (LV2_Options_Option){LV2_OPTIONS_INSTANCE, 0, 0, 0, 0, NULL};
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
typedef enum { CONTROL_IN, CONTROL_OUT, AUDIO_IN, AUDIO_OUT, ATOM_IN, ATOM_OUT, OPTIONAL_PORT, UNSUPPORTED } Kind;

typedef struct {
    LilvNode *input, *output, *audio, *control, *atom, *optional, *integer, *toggled;
} Uris;

static Uris uris_for(LilvWorld *w) {
    Uris u;
    u.input = lilv_new_uri(w, LV2_CORE__InputPort);
    u.output = lilv_new_uri(w, LV2_CORE__OutputPort);
    u.audio = lilv_new_uri(w, LV2_CORE__AudioPort);
    u.control = lilv_new_uri(w, LV2_CORE__ControlPort);
    u.atom = lilv_new_uri(w, LV2_ATOM__AtomPort);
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
        printf(", \"controls\": [");
        bool firstc = true;
        for (uint32_t i = 0; i < n; ++i) {
            const LilvPort *port = lilv_plugin_get_port_by_index(p, i);
            Kind k = kind_of(p, port, &u);
            if (k == AUDIO_IN) ++ins;
            if (k == AUDIO_OUT) ++outs;
            if (k != CONTROL_IN) continue;
            printf("%s{\"index\": %u, \"symbol\": ", firstc ? "" : ", ", i);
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

#define ATOM_CAPACITY 8192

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
        if (index < 0 || index >= (int)n || kinds[index] != CONTROL_IN) return fail("no control input named", key);
        values[index] = value;
    }
    if (block < 1) block = 1;
    if (block > 65536) block = 65536;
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
    max_block = block;
    min_block = 1;
    set_options();
    LV2_URID atom_sequence = map_uri(NULL, LV2_ATOM__Sequence), atom_chunk = map_uri(NULL, LV2_ATOM__Chunk);

    Instance *inst = calloc(instances, sizeof(Instance));
    for (int k = 0; k < instances; ++k) {
        Instance *I = &inst[k];
        I->inst = lilv_plugin_instantiate(p, info.samplerate, features);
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
            lilv_instance_run(I->inst, (uint32_t)frames);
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
        if (index < 0 || index >= (long)n || kinds[index] != CONTROL_IN) return fail("no control input named", argv[a]);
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

    max_block = block;
    min_block = 1;
    set_options();
    LV2_URID atom_sequence = map_uri(NULL, LV2_ATOM__Sequence), atom_chunk = map_uri(NULL, LV2_ATOM__Chunk);
    LV2_URID midi_event = map_uri(NULL, LV2_MIDI__MidiEvent);
    LilvInstance *inst = lilv_plugin_instantiate(p, rate, features);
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
        lilv_instance_run(inst, (uint32_t)frames);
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

/* v2.39.0: a plugin hosted live for the engine, block by block over standard input and output (the protocol is in
   native/HASHOUT_LOG.md, #live-helper): an effect's first two audio inputs take the block, an instrument's first atom
   input takes its MIDI events, and its first two audio outputs (one spread to both) answer. */
static int read_all(void *buf, size_t size) {
    return size == 0 || fread(buf, 1, size, stdin) == size;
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
    for (int a = 5; a < argc; ++a) {
        char *eq = strchr(argv[a], '=');
        if (!eq) continue;
        *eq = 0;
        LilvNode *sym = lilv_new_string(world, argv[a]);
        const LilvPort *port = lilv_plugin_get_port_by_symbol(p, sym);
        lilv_node_free(sym);
        long index = port ? (long)lilv_port_get_index(p, port) : strtol(argv[a], NULL, 10);
        if (index >= 0 && index < (long)n && kinds[index] == CONTROL_IN) values[index] = (float)atof(eq + 1);
    }
    max_block = block;
    min_block = 1;
    set_options();
    LV2_URID atom_sequence = map_uri(NULL, LV2_ATOM__Sequence), atom_chunk = map_uri(NULL, LV2_ATOM__Chunk);
    LV2_URID midi_event = map_uri(NULL, LV2_MIDI__MidiEvent);
    LilvInstance *inst = lilv_plugin_instantiate(p, rate, features);
    if (!inst) return fail("the plugin would not instantiate", uri);
    float *controls = calloc(n, sizeof(float));
    memcpy(controls, values, n * sizeof(float));
    float *in[2] = {calloc(block, sizeof(float)), calloc(block, sizeof(float))};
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
            default:
                lilv_instance_connect_port(inst, i, NULL);
        }
    }
    (void)n_in;
    lilv_instance_activate(inst);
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
        lilv_instance_run(inst, 64);
        worker_after_run();
        if (li < n && controls[li] > 0) latency = (int32_t)llround(controls[li]);
    }
    fwrite(&latency, 4, 1, stdout);
    fflush(stdout);
    uint8_t head[8], raw[8 * 1024];
    float *audio = calloc((size_t)block * 2, sizeof(float));
    for (;;) {
        if (!read_all(head, 8)) break;
        uint32_t frames, count;
        memcpy(&frames, head, 4);
        memcpy(&count, head + 4, 4);
        if (count > 1024) count = 1024;
        if (!read_all(raw, (size_t)count * 8)) break;
        if (frames == 0) { /* no saved state for LV2 plugins here: an empty one */
            uint32_t none = 0;
            fwrite(&none, 4, 1, stdout);
            fflush(stdout);
            break;
        }
        if (frames > (uint32_t)block) return fail("a block longer than 4096 frames", NULL);
        if (!read_all(audio, (size_t)frames * 8)) break;
        memcpy(in[0], audio, frames * sizeof(float));
        memcpy(in[1], audio + frames, frames * sizeof(float));
        for (uint32_t i = 0; i < n; ++i) {
            if (!atoms[i]) continue;
            LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)atoms[i];
            seq->atom.type = kinds[i] == ATOM_IN ? atom_sequence : atom_chunk;
            seq->atom.size = kinds[i] == ATOM_IN ? sizeof(LV2_Atom_Sequence_Body) : ATOM_CAPACITY - sizeof(LV2_Atom);
            seq->body.unit = 0;
            seq->body.pad = 0;
        }
        if (midi_port >= 0) {
            LV2_Atom_Sequence *seq = (LV2_Atom_Sequence *)atoms[midi_port];
            for (uint32_t e = 0; e < count; ++e) {
                uint32_t at;
                memcpy(&at, raw + 8 * e, 4);
                uint32_t room = ATOM_CAPACITY - sizeof(LV2_Atom) - seq->atom.size;
                uint32_t need = (uint32_t)(sizeof(LV2_Atom_Event) + 8);
                if (need > room) break;
                LV2_Atom_Event *ev = (LV2_Atom_Event *)((uint8_t *)LV2_ATOM_BODY(&seq->atom) + seq->atom.size);
                ev->time.frames = at < frames ? at : frames - 1;
                ev->body.type = midi_event;
                ev->body.size = 3;
                uint8_t msg[3] = {raw[8 * e + 4], (uint8_t)(raw[8 * e + 5] & 0x7F), (uint8_t)(raw[8 * e + 6] & 0x7F)};
                memcpy(LV2_ATOM_BODY(&ev->body), msg, 3);
                seq->atom.size += need;
            }
        }
        worker_for(inst);
        lilv_instance_run(inst, frames);
        worker_after_run();
        memcpy(audio, outs[0], frames * sizeof(float));
        memcpy(audio + frames, outs[n_out > 1 ? 1 : 0], frames * sizeof(float));
        if (fwrite(audio, sizeof(float), (size_t)frames * 2, stdout) != (size_t)frames * 2) break;
        fflush(stdout);
    }
    lilv_instance_deactivate(inst);
    lilv_instance_free(inst);
    lilv_world_free(world);
    return 0;
}

int main(int argc, char **argv) {
    if (argc >= 5 && !strcmp(argv[1], "live")) return live(argc, argv);
    if (argc >= 2 && !strcmp(argv[1], "list")) return list();
    if (argc >= 5 && !strcmp(argv[1], "run")) return run(argc, argv);
    if (argc >= 5 && !strcmp(argv[1], "instrument")) return instrument(argc, argv);
    fprintf(stderr, "usage: fwlv2 list | fwlv2 run <uri> <in.wav> <out.wav> [--block N] [--tail S] [port=value ...] | fwlv2 instrument <uri> <notes.txt> <out.wav> [rate] [seconds] [port=value ...] | fwlv2 live <effect|instrument> <uri> <rate> [port=value ...]\n");
    return 2;
}
