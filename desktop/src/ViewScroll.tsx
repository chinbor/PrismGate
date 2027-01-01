import React from 'react';

type Props = { fixed?: boolean; view: string; detailId?: string; children: React.ReactNode };

// 在 React 替换长列表之前读取位置，避免短内容把 scrollTop 截断。
export class ViewScroll extends React.Component<Props> {
  private container = React.createRef<HTMLDivElement>();
  private positions = new Map<string, number>();
  private detailPositions = new Map<string, number>();
  private cancel?: () => void;

  getSnapshotBeforeUpdate(previous: Props) {
    return previous.view === this.props.view ? null : this.container.current!.scrollTop;
  }

  componentDidUpdate(previous: Props, _: unknown, top: number | null) {
    if (top === null) return;
    this.cancel?.();
    const { view, detailId } = this.props;
    if (!previous.detailId && detailId) {
      // 仅在长列表进入详情页时保存离开前的滚动位置
      this.positions.set(previous.view, top);
    } else if (previous.detailId && detailId === previous.detailId) {
      this.detailPositions.set(previous.view, top);
    } else if (!previous.detailId && !detailId) {
      // 一级菜单切换不记忆滚动位置，直接从顶部开始
      this.positions.clear();
    }
    if (detailId !== previous.detailId) this.detailPositions.clear();
    const node = this.container.current!;
    let target = 0;
    if (detailId) {
      target = this.detailPositions.get(view) ?? 0;
    } else if (previous.detailId) {
      target = this.positions.get(view) ?? 0;
      this.positions.clear();
    }
    node.scrollTop = target;
    if (!target) return;

    // 数据、缩略图或动态面板可能晚于首帧出现。用户开始操作后停止自动定位。
    let frame = 0;
    const observer = new ResizeObserver(restore);
    const timer = window.setTimeout(stop, 10000);
    const events = ['wheel', 'pointerdown', 'touchstart', 'keydown'];
    function stop() {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      observer.disconnect();
      for (const event of events) node.removeEventListener(event, stop);
    }
    function restore() {
      node.scrollTop = target;
      if (Math.abs(node.scrollTop - target) < 1) stop();
    }
    this.cancel = stop;
    for (const event of events) node.addEventListener(event, stop);
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (node.firstElementChild) observer.observe(node.firstElementChild);
        restore();
      });
    });
  }

  componentWillUnmount() {
    this.cancel?.();
  }

  render() {
    return (
      <div className={this.props.fixed ? 'scroll min-h-0 overflow-hidden' : 'scroll'} ref={this.container}>
        {this.props.children}
      </div>
    );
  }
}
