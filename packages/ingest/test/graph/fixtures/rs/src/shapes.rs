pub enum Kind {
    Square,
    Circle(f64),
}

pub struct Square {
    pub side: u32,
}

pub trait Area {
    fn area(&self) -> u32;
}

impl Area for Square {
    fn area(&self) -> u32 {
        self.side * self.side
    }
}

pub fn area(side: usize) -> usize {
    side * side
}
