func measure(_ text: String) -> Int { text.count }

func run(shape: Shape, store: Store) -> Int {
    let label = "🙂"; let n = measure(label)
    let circle = Circle(radius: 2)
    let twice = Doubler()
    print(circle[3], twice(n))
    _ = activeStore()
    _ = platformName()
    _ = (circle + circle).doubled()
    _ = Square(side: 1).area()
    _ = Mode.off(reason: 1)
    return shape.area() + Int(store.readKey()) + `default`()
}
