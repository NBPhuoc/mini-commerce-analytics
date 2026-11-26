export default function Home() {
  return (
    <div className="min-h-screen bg-stone-50 text-stone-900">
      <header className="border-b border-stone-200 bg-white">
        <div className="mx-auto max-w-5xl px-6 py-5 text-lg font-bold">
          Mini Commerce
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-6 py-20">
        <p className="text-sm font-semibold uppercase tracking-wide text-emerald-700">
          Cửa hàng trực tuyến
        </p>
        <h1 className="mt-4 max-w-2xl text-4xl font-bold leading-tight sm:text-5xl">
          Chào mừng bạn đến với Mini Commerce
        </h1>
        <p className="mt-6 max-w-2xl text-lg leading-relaxed text-stone-700">
          Cửa hàng đang được chuẩn bị. Danh mục sản phẩm và tính năng mua sắm sẽ
          có trong các giai đoạn tiếp theo.
        </p>
      </main>
    </div>
  );
}
