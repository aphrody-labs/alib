mod shapes;
use std::collections::HashMap;

pub struct Registry {
    items: HashMap<String, shapes::Square>,
}

impl Registry {
    pub fn new() -> Self {
        Registry { items: HashMap::new() }
    }
    pub fn add(&mut self, s: shapes::Square) {
        self.count();
        self.items.insert(String::new(), s);
    }
    fn count(&self) -> usize {
        shapes::area(2)
    }
}
