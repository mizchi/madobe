///|
let count : Ref[Int32] = Ref(0)

///|
fn node(
  id : String,
  role : @types.Role,
  label : String,
  children? : Array[String] = [],
  actions? : Array[@types.ActionName] = [],
) -> @types.Node {
  {
    id,
    role,
    label: Some(label),
    value: None,
    checked: None,
    disabled: false,
    sensitive: false,
    actions,
    children,
  }
}

///|
fn publish(focus : String?) -> Unit {
  @host.emit({
    root: Some("root"),
    focus,
    nodes: [
      node("root", X_WINDOW, "Counter (MoonBit)", children=["count", "add"]),
      node("count", HEADING, "Count: \{count.val}"),
      node("add", BUTTON, "Add one", actions=[CLICK, FOCUS]),
    ],
    remove: [],
  })
}

///|
pub fn start() -> Unit {
  publish(None)
}

///|
pub fn on_action(req : @types.ActionRequest) -> Unit {
  match req {
    { target: "add", action: CLICK, .. } => {
      if count.val < 2_147_483_647 {
        count.val += 1
      }
      publish(Some("add"))
    }
    { target: "add", action: FOCUS, .. } => publish(Some("add"))
    _ => ()
  }
}
