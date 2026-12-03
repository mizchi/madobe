wit_bindgen::generate!({ world: "gui-app", path: "../../component/wit" });

use exports::gui::app::app::Guest;
use gui::app::host::emit;
use gui::app::types::{ActionName, ActionRequest, Node, Role, TreeUpdate};
use std::cell::Cell;

thread_local! {
    static COUNT: Cell<u32> = const { Cell::new(0) };
}

fn node(id: &str, role: Role, label: String) -> Node {
    Node {
        id: id.into(),
        role,
        label: Some(label),
        value: None,
        checked: None,
        disabled: false,
        sensitive: false,
        actions: vec![],
        children: vec![],
    }
}

fn publish(count: u32, focused: bool) {
    emit(&TreeUpdate {
        root: Some("root".into()),
        focus: focused.then(|| "add".into()),
        nodes: vec![
            Node {
                children: vec!["count".into(), "add".into()],
                ..node("root", Role::XWindow, "Counter (Rust)".into())
            },
            node("count", Role::Heading, format!("Count: {count}")),
            Node {
                actions: vec![ActionName::Click, ActionName::Focus],
                ..node("add", Role::Button, "Add one".into())
            },
        ],
        remove: vec![],
    });
}

struct Counter;
impl Guest for Counter {
    fn start() {
        publish(0, false);
    }

    fn on_action(req: ActionRequest) {
        if req.target != "add" {
            return;
        }
        let count = COUNT.get();
        match req.action {
            ActionName::Click => {
                let next = count.saturating_add(1);
                COUNT.set(next);
                publish(next, true);
            }
            ActionName::Focus => publish(count, true),
            _ => {}
        }
    }
}

export!(Counter);
