#include "gui_app.h"
#include <inttypes.h>
#include <stdio.h>
#include <string.h>

extern void start_counter(void);
extern void act_on_counter(bool increment);
// Odin qualifies Wasm foreign symbols with their module before linking.
void publish_counter(uint32_t count, bool focused) __asm__("counter_bridge..publish_counter");

static gui_app_string_t string(const char *value) {
    gui_app_string_t result;
    gui_app_string_set(&result, value);
    return result;
}

static gui_app_types_node_t node(const char *id, gui_app_types_role_t role, const char *label) {
    return (gui_app_types_node_t){
        .id = string(id), .role = role, .label = {true, string(label)},
    };
}

void publish_counter(uint32_t count, bool focused) {
    char label[32];
    snprintf(label, sizeof(label), "Count: %" PRIu32, count);
    gui_app_string_t children[] = {string("count"), string("add")};
    gui_app_types_action_name_t actions[] = {
        GUI_APP_TYPES_ACTION_NAME_CLICK, GUI_APP_TYPES_ACTION_NAME_FOCUS,
    };
    gui_app_types_node_t nodes[] = {
        node("root", GUI_APP_TYPES_ROLE_X_WINDOW, "Counter (Odin)"),
        node("count", GUI_APP_TYPES_ROLE_HEADING, label),
        node("add", GUI_APP_TYPES_ROLE_BUTTON, "Add one"),
    };
    nodes[0].children = (gui_app_list_string_t){children, 2};
    nodes[2].actions = (gui_app_types_list_action_name_t){actions, 2};
    gui_app_host_tree_update_t update = {
        .root = {true, string("root")},
        .focus = {focused, string("add")},
        .nodes = {nodes, 3},
    };
    gui_app_host_emit(&update);
}

void exports_gui_app_app_start(void) {
    start_counter();
}

void exports_gui_app_app_on_action(exports_gui_app_app_action_request_t *req) {
    bool add = req->target.len == 3 && memcmp(req->target.ptr, "add", 3) == 0;
    if (add && (req->action == GUI_APP_TYPES_ACTION_NAME_CLICK ||
                req->action == GUI_APP_TYPES_ACTION_NAME_FOCUS)) {
        act_on_counter(req->action == GUI_APP_TYPES_ACTION_NAME_CLICK);
    }
    exports_gui_app_app_action_request_free(req);
}
