import Swift

protocol Shape {
    var sides: Int { get }
    func area() -> Int
}

struct Square: Shape {
    var side: Int
    var sides: Int { 4 }
    func area() -> Int { side * side }
}

class Circle: Shape {
    let radius: Int
    init(radius: Int) { self.radius = radius }
    var sides: Int { 0 }
    func area() -> Int { 3 * radius * radius }
    subscript(scale: Int) -> Int { radius * scale }
    static func + (lhs: Circle, rhs: Circle) -> Circle { Circle(radius: lhs.radius + rhs.radius) }
}

extension Circle {
    func doubled() -> Circle { self + self }
}

enum Mode { case on, off(reason: Int) }

struct Doubler {
    func callAsFunction(_ x: Int) -> Int { x * 2 }
}

func `default`() -> Int { 0 }
